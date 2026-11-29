import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

import {
  parseRunnerImageReleaseArgs,
  runCommand,
  runRunnerImageRelease as runRunnerImageReleaseImpl,
  type RunnerImageReleaseOptions,
  type RunnerImageReleaseRuntime,
} from "../../scripts/runner-image-release.ts";
import {
  dashboardAssetTreeSeal,
  injectPlatformSourcePaths,
  readPlatformContainerRollout,
} from "../../scripts/platform-worker-release.ts";
import { platformReleaseSourceAuthorityDigest } from "../../scripts/lib/platform-release-source.ts";
import { authorizeRunnerRegistryPull } from "../../scripts/lib/runner-image-registry-auth.ts";
import {
  RUNNER_IMAGE_NATIVE_CANDIDATE_KIND,
  RUNNER_IMAGE_NATIVE_PROOF_KIND,
} from "../../scripts/lib/runner-image-native-proof.ts";

import {
  isPublishedRunnerImageBuildRecord,
  isRunnerImageRuntimeInputPlanProof,
  runnerImageRuntimeInputPlanProofFromBuildRecord,
  runnerImageBuildRuntimeInputPlanProofFromBuildRecord,
} from "../../scripts/runner-image-release-contract.ts";
import {
  RUNNER_IMAGE_METERED_NATIVE_REPORT_KIND,
} from "../../scripts/lib/runner-image-profile.ts";

const roots: string[] = [];
const COMMIT = "a".repeat(40);
const RECONCILER_COMMIT = "9".repeat(40);
const REPOSITORY = "https://github.com/tako0614/takosumi.git";
const PREVIOUS =
  `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${"c".repeat(64)}`;
const NEXT =
  `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${"d".repeat(64)}`;
const APPLICATION_ID = "application";
const APPLICATION_NAME = "takosumi-staging-opentofurunnerobject";
const PREDECESSOR_VERSION = "11111111-1111-4111-8111-111111111111";
const DEPLOYED_VERSION = "22222222-2222-4222-8222-222222222222";
const OPENTOFU_SHA256 = "9".repeat(64);
const RUNNER_BOOT_SMOKE_MARKER = "takosumi-runner-boot-ok";
const DOCKERFILE = [
  "FROM scratch",
  "ARG OPENTOFU_VERSION=1.12.5",
  `ARG OPENTOFU_SHA256=${OPENTOFU_SHA256}`,
  "",
].join("\n");
const TRANSPORT_TAG = `r-${COMMIT.slice(0, 12)}-${sha256(DOCKERFILE).slice(7, 19)}-${"01".repeat(16)}`;
const TRANSPORT_REF =
  `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner:${TRANSPORT_TAG}`;
const DOCKER_29_PROVENANCE_INDEX_ID =
  "sha256:545554bafc859f22db83ee44ae7a18323bfd937460c39aae012935388b4f89c5";
const DOCKER_29_SINGLE_MANIFEST_ID =
  "sha256:aadeb8bcd4a034e70bb181f1bf617c5d9b2e07485eb19fc04cc17c69e1977c50";
const DOCKER_29_SINGLE_MANIFEST_REF =
  `${PREVIOUS.slice(0, PREVIOUS.indexOf("@"))}@${DOCKER_29_SINGLE_MANIFEST_ID}`;

function runRunnerImageRelease(
  options: RunnerImageReleaseOptions,
  runtime: RunnerImageReleaseRuntime = {},
): Promise<unknown> {
  return runRunnerImageReleaseImpl(
    options,
    options.command === "reconcile"
      ? {
          accountId: "b".repeat(32),
          registryPullAuth: async () => {},
          ...runtime,
        }
      : runtime,
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

type Fixture = ReturnType<typeof fixture>;

function fixture(
  image = PREVIOUS,
  main?: string,
  workerName = "takosumi-staging",
) {
  const directory = mkdtempSync(join(tmpdir(), "takosumi-runner-release-"));
  roots.push(directory);
  const repository = join(directory, "takosumi");
  const operator = join(directory, "operator");
  mkdirSync(join(repository, "runner"), { recursive: true });
  mkdirSync(join(repository, "deploy", "platform"), { recursive: true });
  mkdirSync(join(repository, "dashboard", "dist"), { recursive: true });
  mkdirSync(operator, { recursive: true, mode: 0o700 });
  writeFileSync(join(repository, "runner", "Dockerfile"), DOCKERFILE);
  writeFileSync(
    join(repository, "deploy", "platform", "entry-worker.ts"),
    "export default {};\n",
  );
  writeFileSync(join(repository, "wrong-worker.ts"), "export default {};\n");
  writeFileSync(join(repository, "dashboard", "dist", "index.html"), "ok");
  const config = join(operator, "wrangler.toml");
  const configSource = realizedConfig(
    repository,
    operator,
    image,
    main,
    workerName,
  );
  writeFileSync(config, configSource);
  const sourcePin = join(operator, "wrangler.source.json");
  writeSourcePin(sourcePin, COMMIT);
  return {
    repository,
    operator,
    config,
    sourcePin,
    configSource,
    evidence: join(operator, "runner-release.jsonl"),
    state: join(operator, "runner-publication-state.jsonl"),
    buildEvidence: join(operator, "runner-build.jsonl"),
    platformEvidence: join(operator, "platform-evidence.json"),
    candidateImage: join(operator, "runner-image.tar"),
    candidateRecord: join(operator, "candidate.json"),
    candidateAttestation: join(operator, "attestation.jsonl"),
  };
}

function realizedConfig(
  repository: string,
  operator: string,
  image: string,
  main?: string,
  workerName = "takosumi-staging",
): string {
  return [
    `name = ${JSON.stringify(workerName)}`,
    ...(main
      ? [`main = ${JSON.stringify(relative(operator, join(repository, main)))}`]
      : []),
    "",
    "[assets]",
    ...(main
      ? [
          `directory = ${JSON.stringify(relative(operator, join(repository, "dashboard", "dist")))}`,
        ]
      : []),
    "",
    "[[containers]]",
    'class_name = "OpenTofuRunnerObject"',
    `image = ${JSON.stringify(image)}`,
    'instance_type = "dev"',
    "max_instances = 1",
    "",
    "[[migrations]]",
    'tag = "v1"',
    'new_sqlite_classes = ["OpenTofuRunnerObject"]',
    "",
  ].join("\n");
}

function writeSourcePin(path: string, commit: string): void {
  writeFileSync(
    path,
    `${JSON.stringify({
      kind: "takosumi.platform-release-source@v1",
      repository: REPOSITORY,
      commit,
    })}\n`,
  );
}

function gitFor(
  branch: string,
  remoteCommitOrOptions:
    | string
    | Readonly<{
        head?: string;
        originCommit?: string;
        remoteCommit?: string;
        replaceRefs?: string;
        missingCommits?: readonly string[];
        resolvedCommits?: Readonly<Record<string, string>>;
        nonAncestorPairs?: readonly string[];
      }> = COMMIT,
) {
  const options = typeof remoteCommitOrOptions === "string"
    ? {
        head: COMMIT,
        originCommit: remoteCommitOrOptions,
        remoteCommit: remoteCommitOrOptions,
      }
    : remoteCommitOrOptions;
  const head = options.head ?? COMMIT;
  const originCommit = options.originCommit ?? options.remoteCommit ?? head;
  const remoteCommit = options.remoteCommit ?? head;
  return async (_root: string, args: readonly string[]): Promise<string> => {
    const noReplaceObjects = args[0] === "--no-replace-objects";
    const gitArgs = noReplaceObjects ? args.slice(1) : args;
    if (gitArgs[0] === "for-each-ref") {
      if (!noReplaceObjects) throw new Error("replace refs must be inspected without replacement");
      return options.replaceRefs ?? "";
    }
    if (gitArgs[0] === "status") return "";
    if (gitArgs.join(" ") === "branch --show-current") return branch;
    if (gitArgs.join(" ") === "remote get-url origin") return REPOSITORY;
    // The shared production-routine lineage predicate
    // (scripts/lib/deploy-lineage.ts) speaks these; the release's own checks
    // speak the ones below. Both run through this one seam.
    if (gitArgs.join(" ") === "symbolic-ref --quiet --short HEAD") {
      if (!branch) throw new Error("detached HEAD");
      return branch;
    }
    if (gitArgs[0] === "fetch") return "";
    if (gitArgs.join(" ") === `rev-parse --verify refs/remotes/origin/${branch}`) {
      return originCommit;
    }
    if (gitArgs.join(" ") === "rev-parse HEAD") return head;
    if (gitArgs.join(" ") === `rev-parse origin/${branch}`) return originCommit;
    if (gitArgs[0] === "ls-remote") {
      return `${remoteCommit}\trefs/heads/${branch}`;
    }
    if (gitArgs[0] === "rev-parse" && gitArgs[1] === "--verify") {
      if (!noReplaceObjects) throw new Error("commit resolution must disable replacement");
      const commit = gitArgs[2]?.replace(/\^\{commit\}$/u, "") ?? "";
      if (options.missingCommits?.includes(commit)) throw new Error("missing commit");
      return options.resolvedCommits?.[commit] ?? commit;
    }
    if (gitArgs[0] === "merge-base" && gitArgs[1] === "--is-ancestor") {
      // The lineage predicate asks the plain question; the reconciliation path
      // asks it with replacement disabled, and that distinction is its own.
      if (!noReplaceObjects && gitArgs[2] === head && gitArgs[3] === originCommit) {
        return "";
      }
      if (!noReplaceObjects) throw new Error("ancestry must disable replacement");
      const pair = `${gitArgs[2]}:${gitArgs[3]}`;
      if (options.nonAncestorPairs?.includes(pair)) throw new Error("not an ancestor");
      return "";
    }
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  };
}

function buildOptions(
  input: Fixture,
  environment: "staging" | "production" = "staging",
  execute = false,
) {
  return {
    command: "build" as const,
    config: input.config,
    environment,
    release: "release-1",
    evidence: input.evidence,
    state: input.state,
    ...(execute ? { review: "operator:builder" } : {}),
    execute,
  };
}

function recoverJournalOptions(input: Fixture) {
  return {
    ...buildOptions(input, "staging", true),
    command: "recover-journal" as const,
    review: "operator:recovery-reviewer",
  };
}

function candidateBuildOptions(input: Fixture) {
  return parseRunnerImageReleaseArgs([
    "build",
    "--config",
    input.config,
    "--environment",
    "staging",
    "--release",
    "release-1",
    "--evidence",
    input.evidence,
    "--state",
    input.state,
    "--candidate-image",
    input.candidateImage,
    "--candidate-record",
    input.candidateRecord,
    "--candidate-attestation",
    input.candidateAttestation,
    "--review",
    "operator:builder",
    "--execute",
  ]);
}

function writeCandidateArtifacts(
  input: Fixture,
  overrides: Readonly<{
    repository?: string;
    commit?: string;
    treeSha256?: string;
    dockerfileSha256?: string;
    archiveSha256?: string;
    descriptorDigest?: string;
    descriptorMediaType?: string;
    architecture?: string;
  }> = {},
): void {
  const archive = "authenticated candidate image archive\n";
  const repository = overrides.repository ?? REPOSITORY;
  const commit = overrides.commit ?? COMMIT;
  const descriptorDigest = overrides.descriptorDigest ?? `sha256:${"d".repeat(64)}`;
  writePrivate(input.candidateImage, archive);
  writePrivate(input.candidateAttestation, '{"bundle":"offline"}\n');
  writePrivate(
    input.candidateRecord,
    `${JSON.stringify({
      kind: RUNNER_IMAGE_NATIVE_CANDIDATE_KIND,
      observedAt: "2026-09-06T00:00:00.000Z",
      source: {
        repository,
        commit,
        authoritySha256: sourceAuthorityDigest(repository, commit),
        treeSha256:
          overrides.treeSha256 ?? dashboardAssetTreeSeal(input.repository).digest,
        dockerfileSha256:
          overrides.dockerfileSha256 ??
          sha256(readFileSync(join(input.repository, "runner", "Dockerfile"))),
      },
      image: {
        tag: `takosumi-runner-native-candidate:${commit}`,
        localImageId: `sha256:${"d".repeat(64)}`,
        descriptorDigest,
        descriptorMediaType:
          overrides.descriptorMediaType ??
          "application/vnd.docker.distribution.manifest.v2+json",
        platform: {
          os: "linux",
          architecture: overrides.architecture ?? "amd64",
        },
      },
      archive: {
        name: "runner-image.tar",
        size: Buffer.byteLength(archive),
        sha256: overrides.archiveSha256 ?? sha256(archive),
      },
      nativeProof: {
        kind: RUNNER_IMAGE_NATIVE_PROOF_KIND,
        descriptorDigest,
        hardenedRuntimeInputPlan: "passed",
        fullHttpPlanApply: "passed",
      },
    })}\n`,
  );
}

function verifyOptions(input: Fixture, execute = true) {
  return {
    command: "verify" as const,
    config: input.config,
    environment: "staging" as const,
    release: "release-1",
    evidence: input.evidence,
    buildEvidence: input.buildEvidence,
    platformEvidence: input.platformEvidence,
    ...(execute ? { review: "operator:verifier" } : {}),
    execute,
  };
}

function writeBuildEvidence(
  input: Fixture,
  overrides: Readonly<{
    branch?: string;
    commit?: string;
    configPath?: string;
    expectedActivationSha256?: string;
    immutableRef?: string;
    review?: string;
  }> = {},
): void {
  const buildSource = realizedConfig(
    input.repository,
    input.operator,
    PREVIOUS,
  );
  const record = {
    kind: "takosumi.runner-image-release@v3",
    operation: "build",
    status: "published",
    environment: "staging",
    release: "release-1",
    observedAt: "2026-08-27T00:00:00.000Z",
    source: {
      branch: overrides.branch ?? "fix/TASK-0032-runner-image",
      repository: REPOSITORY,
      commit: overrides.commit ?? COMMIT,
      authoritySha256: sourceAuthorityDigest(
        REPOSITORY,
        overrides.commit ?? COMMIT,
      ),
      dockerfileSha256: sha256(
        readFileSync(join(input.repository, "runner", "Dockerfile")),
      ),
      buildContextSha256: dashboardAssetTreeSeal(input.repository).digest,
    },
    config: {
      path: overrides.configPath ?? input.config,
      buildSha256: sha256(buildSource),
      expectedActivationSha256:
        overrides.expectedActivationSha256 ?? sha256(input.configSource),
      previousImage: PREVIOUS,
    },
    image: {
      transportTag: TRANSPORT_TAG,
      transportRef: TRANSPORT_REF,
      immutableRef: overrides.immutableRef ?? NEXT,
      imageConfigDigest: `sha256:${"f".repeat(64)}`,
    },
    runtimeInputPlanProof: {
      kind: "takosumi.runner-image-runtime-input-plan-proof@v1",
      image: overrides.immutableRef ?? NEXT,
    },
    review: overrides.review ?? "operator:builder",
  };
  writePrivate(input.buildEvidence, `${JSON.stringify(record)}\n`);
}

function writePlatformEvidence(
  input: Fixture,
  overrides: Readonly<{
    configSha256?: string;
    configPath?: string;
    sourceCommit?: string;
    deployedVersionId?: string;
  }> = {},
): void {
  const record = {
    kind: "takosumi.platform-worker-release-evidence@v3",
    status: "ready",
    environment: "staging",
    sourceRepository: REPOSITORY,
    sourceCommit: overrides.sourceCommit ?? COMMIT,
    sourceAuthoritySha256: sourceAuthorityDigest(
      REPOSITORY,
      overrides.sourceCommit ?? COMMIT,
    ),
    configPath: overrides.configPath ?? input.config,
    configSha256: overrides.configSha256 ?? sha256(input.configSource),
    dashboardAssetsSha256: `sha256:${"e".repeat(64)}`,
    predecessorVersionId: PREDECESSOR_VERSION,
    deployedVersionId: overrides.deployedVersionId ?? DEPLOYED_VERSION,
    planConfirmation: `sha256:${"f".repeat(64)}`,
    reviewer: "operator:platform-reviewer",
  };
  writePrivate(input.platformEvidence, `${JSON.stringify(record)}\n`);
}

function writePrivate(path: string, source: string): void {
  writeFileSync(path, source, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function publicationCoordinationPaths(
  root: string,
  environment: "staging" | "production" = "staging",
) {
  const imageRepository = PREVIOUS.slice(0, PREVIOUS.indexOf("@"));
  const scope = JSON.stringify({
    kind: "takosumi.runner-image-publication-scope@v1",
    environment,
    imageRepository,
  });
  const key = sha256(scope).slice("sha256:".length);
  return {
    locator: join(root, `${key}.locator.json`),
    recoveryLocator: join(root, `${key}.locator-v4.json`),
    lock: join(root, `${key}.lock`),
  };
}

function publicationAttempt(
  input: Fixture,
  overrides: Readonly<{
    branch?: string;
    repository?: string;
    commit?: string;
    dockerfileSha256?: string;
    buildContextSha256?: string;
    configPath?: string;
    configSha256?: string;
    previousImage?: string;
    transportRef?: string;
    localImageId?: string;
    localDescriptorDigest?: string | null;
  }> = {},
) {
  const repository = overrides.repository ?? REPOSITORY;
  const localDescriptorDigest = overrides.localDescriptorDigest === undefined
    ? null
    : overrides.localDescriptorDigest;
  return {
    kind: "takosumi.runner-image-publication-state@v2",
    status: "publication-started",
    environment: "staging",
    release: "release-1",
    observedAt: "2026-08-27T00:00:00.000Z",
    source: {
      branch: overrides.branch ?? "fix/TASK-0032-runner-image",
      repository,
      commit: overrides.commit ?? COMMIT,
      authoritySha256: sourceAuthorityDigest(
        repository,
        overrides.commit ?? COMMIT,
      ),
      dockerfileSha256: overrides.dockerfileSha256 ?? sha256(DOCKERFILE),
      buildContextSha256:
        overrides.buildContextSha256 ?? dashboardAssetTreeSeal(input.repository).digest,
    },
    config: {
      path: overrides.configPath ?? input.config,
      buildSha256: overrides.configSha256 ?? sha256(input.configSource),
      previousImage: overrides.previousImage ?? PREVIOUS,
    },
    image: {
      transportTag: TRANSPORT_TAG,
      transportRef: overrides.transportRef ?? TRANSPORT_REF,
      localImageId: overrides.localImageId ?? `sha256:${"d".repeat(64)}`,
      ...(localDescriptorDigest === null ? {} : { localDescriptorDigest }),
    },
    review: "operator:builder",
  } as const;
}

function legacyPublicationAttempt(
  input: Fixture,
  overrides: Readonly<{
    release?: string;
    transportTag?: string;
    transportRef?: string;
    localDescriptorDigest?: string | null;
    observedAt?: string;
    environment?: "staging" | "production";
    configPath?: string;
    previousImage?: string;
  }> = {},
) {
  const transportTag = overrides.transportTag ?? `legacy-${"0".repeat(8)}`;
  const imageRepository = PREVIOUS.slice(0, PREVIOUS.indexOf("@"));
  const localDescriptorDigest = overrides.localDescriptorDigest === undefined
    ? `sha256:${"d".repeat(64)}`
    : overrides.localDescriptorDigest;
  return {
    kind: "takosumi.runner-image-publication-state@v1",
    status: "publication-started",
    environment: overrides.environment ?? "staging",
    release: overrides.release ?? "legacy-release-1",
    observedAt: overrides.observedAt ?? "2026-08-27T00:00:00.000Z",
    source: {
      branch: "fix/TASK-0032-runner-image",
      commit: COMMIT,
      dockerfileSha256: sha256(DOCKERFILE),
      buildContextSha256: dashboardAssetTreeSeal(input.repository).digest,
    },
    config: {
      path: overrides.configPath ?? input.config,
      buildSha256: sha256(input.configSource),
      previousImage: overrides.previousImage ?? PREVIOUS,
    },
    image: {
      transportTag,
      transportRef: overrides.transportRef ?? `${imageRepository}:${transportTag}`,
      localImageId: `sha256:${"d".repeat(64)}`,
      ...(localDescriptorDigest === null ? {} : { localDescriptorDigest }),
    },
    review: "operator:builder",
  } as const;
}

function legacyPublicationResolution(
  attempt: ReturnType<typeof legacyPublicationAttempt>,
  overrides: Readonly<{
    release?: string;
    transportRef?: string;
    immutableRef?: string;
    imageConfigDigest?: string;
    observedAt?: string;
    buildObservedAt?: string;
    environment?: "staging" | "production";
    reconciledBy?: Readonly<{ branch: string; commit: string }>;
  }> = {},
) {
  const transportRef = overrides.transportRef ?? attempt.image.transportRef;
  const immutableRef = overrides.immutableRef ?? NEXT;
  const imageConfigDigest = overrides.imageConfigDigest ?? `sha256:${"f".repeat(64)}`;
  const build = {
    kind: "takosumi.runner-image-release@v2",
    operation: "build",
    status: "published",
    environment: overrides.environment ?? attempt.environment,
    release: overrides.release ?? attempt.release,
    observedAt: overrides.buildObservedAt ?? "2026-08-27T00:00:30.000Z",
    source: { ...attempt.source },
    config: {
      ...attempt.config,
      expectedActivationSha256: `sha256:${"a".repeat(64)}`,
    },
    image: {
      transportTag: attempt.image.transportTag,
      transportRef,
      immutableRef,
      imageConfigDigest,
    },
    ...(overrides.reconciledBy ? { reconciledBy: overrides.reconciledBy } : {}),
    review: attempt.review,
  } as const;
  return {
    kind: "takosumi.runner-image-publication-state@v1",
    status: "published",
    environment: overrides.environment ?? attempt.environment,
    release: overrides.release ?? attempt.release,
    observedAt: overrides.observedAt ?? "2026-08-27T00:01:00.000Z",
    transportRef,
    immutableRef,
    imageConfigDigest,
    build,
  } as const;
}

function legacyPublicationPrefix(input: Fixture, count = 4): string {
  const records: unknown[] = [];
  for (let index = 1; index <= count; index += 1) {
    const digest = String(index).repeat(64);
    const attempt = legacyPublicationAttempt(input, {
      release: `legacy-release-${index}`,
      transportTag: `legacy-${index}`,
      observedAt: `2026-08-27T00:0${index}:00.000Z`,
      localDescriptorDigest: `sha256:${digest}`,
    });
    records.push(
      attempt,
      legacyPublicationResolution(attempt, {
        release: attempt.release,
        transportRef: attempt.image.transportRef,
        immutableRef:
          `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${digest}`,
        observedAt: `2026-08-27T00:0${index}:30.000Z`,
        buildObservedAt: `2026-08-27T00:0${index}:15.000Z`,
      }),
    );
  }
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

async function bindEmptyPublicationJournalThroughFailedBuild(
  input: Fixture,
  journalRoot: string,
): Promise<bigint> {
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      ...buildRuntime(input, async (executable, args) => {
        if (executable === "docker" && args[0] === "buildx") {
          return { exitCode: 1, stdout: "", stderr: "simulated build failure" };
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      }),
      publicationJournalRoot: journalRoot,
    }),
  ).rejects.toThrow();
  expect(readFileSync(input.state, "utf8")).toBe("");
  expect(existsSync(publicationCoordinationPaths(journalRoot).locator)).toBeTrue();
  return statSync(input.state).ino;
}

async function replaceAndRecoverPublicationJournal(
  input: Fixture,
  journalRoot: string,
  source: string,
) {
  await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
  const coordination = publicationCoordinationPaths(journalRoot);
  const predecessorBytes = readFileSync(coordination.locator);
  const predecessorInode = statSync(coordination.locator).ino;
  const displaced = join(input.operator, "displaced-publication-state.jsonl");
  renameSync(input.state, displaced);
  writePrivate(input.state, source);
  const result = await runRunnerImageRelease(recoverJournalOptions(input), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    publicationJournalRoot: journalRoot,
  });
  return {
    result,
    coordination,
    predecessorBytes,
    predecessorInode,
  };
}

function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function sourceAuthorityDigest(
  repository: string,
  commit: string,
): string {
  return platformReleaseSourceAuthorityDigest({
    kind: "takosumi.platform-release-source@v1",
    repository,
    commit,
  });
}

function healthySummary(image = NEXT, name = APPLICATION_NAME) {
  return {
    id: APPLICATION_ID,
    name,
    state: "ready",
    image,
    version: 7,
  };
}

function healthyDetail(
  image = NEXT,
  overrides: Readonly<{
    id?: string;
    name?: string;
    state?: unknown;
    activeRolloutId?: string | null;
    failed?: number;
    starting?: number;
    scheduling?: number;
    errors?: readonly unknown[];
  }> = {},
) {
  return {
    id: overrides.id ?? APPLICATION_ID,
    name: overrides.name ?? APPLICATION_NAME,
    version: 7,
    ...(Object.hasOwn(overrides, "state") ? { state: overrides.state } : {}),
    configuration: { image },
    active_rollout_id: overrides.activeRolloutId ?? null,
    health: {
      instances: {
        active: 1,
        healthy: 1,
        failed: overrides.failed ?? 0,
        starting: overrides.starting ?? 0,
        scheduling: overrides.scheduling ?? 0,
      },
      errors: overrides.errors ?? [],
    },
  };
}

function verificationCommand(
  overrides: Readonly<{
    servingVersionId?: string;
    summary?: unknown;
    detail?: unknown;
  }> = {},
) {
  const calls: readonly string[][] = [] as unknown as string[][];
  const mutable = calls as string[][];
  return {
    calls,
    command: async (_executable: string, args: readonly string[]) => {
      mutable.push([...args]);
      if (args[1] === "deployments" && args[2] === "status") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "deployment",
            versions: [
              {
                version_id: overrides.servingVersionId ?? DEPLOYED_VERSION,
                percentage: 100,
              },
            ],
          }),
          stderr: "",
        };
      }
      if (args[1] === "containers" && args[2] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            overrides.summary ?? healthySummary(),
          ]),
          stderr: "",
        };
      }
      if (args[1] === "containers" && args[2] === "info") {
        return {
          exitCode: 0,
          stdout: JSON.stringify(overrides.detail ?? healthyDetail()),
          stderr: "",
        };
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    },
  };
}

function verifyLinkedRollout(
  fault?: "unlinked" | "wrong-target" | "changed-worker" | "detail-errors",
) {
  const rolloutId = "33333333-3333-4333-8333-333333333333";
  const previous = { ...healthySummary(PREVIOUS), version: 125 };
  const next = { ...healthySummary(NEXT), version: 126 };
  const detail = {
    ...healthyDetail(NEXT),
    version: 126,
    ...(fault === "detail-errors" ? { errors: ["container error"] } : {}),
  };
  const nativeHealth = detail.health;
  const oldNative = {
    id: APPLICATION_ID,
    name: APPLICATION_NAME,
    account_id: "b".repeat(32),
    configuration: { image: PREVIOUS },
    version: 125,
    health: nativeHealth,
    active_rollout_id: rolloutId,
  };
  const newNative = {
    ...oldNative,
    configuration: { image: NEXT },
    version: 126,
    active_rollout_id: null,
  };
  const rollout = {
    id: rolloutId,
    ...(fault === "unlinked" ? { application_id: "another-application" } : {}),
    kind: "full_auto",
    status: "completed",
    strategy: "rolling",
    created_at: "2026-09-11T00:00:00.000Z",
    last_updated_at: "2026-09-11T00:01:00.000Z",
    current_version: 125,
    target_version: 126,
    current_configuration: { image: PREVIOUS },
    target_configuration: { image: fault === "wrong-target" ? PREVIOUS : NEXT },
    progress: {
      total_steps: 1,
      current_step: 1,
      updated_instances: 1,
      total_instances: 1,
      version_distribution: {
        target_version_instances: 1,
        current_version_instances: 0,
        target_version_percentage: 100,
      },
    },
    health: nativeHealth,
    steps: [{
      id: 1,
      status: "completed",
      step_size: { percentage: 100 },
      started_at: "2026-09-11T00:00:00.000Z",
      completed_at: "2026-09-11T00:01:00.000Z",
    }],
  };
  const reads = { worker: 0, cliList: 0, cliInfo: 0, nativeList: 0, nativeRollout: 0 };
  const command: NonNullable<RunnerImageReleaseRuntime["command"]> = async (_executable, args) => {
    if (args[1] === "deployments" && args[2] === "status") {
      reads.worker += 1;
      return { exitCode: 0, stdout: JSON.stringify({
        id: "deployment",
        versions: [{ version_id: fault === "changed-worker" && reads.worker > 1
          ? PREDECESSOR_VERSION : DEPLOYED_VERSION, percentage: 100 }],
      }), stderr: "" };
    }
    if (args[1] === "containers" && args[2] === "list") {
      reads.cliList += 1;
      return { exitCode: 0, stdout: JSON.stringify([previous]), stderr: "" };
    }
    if (args[1] === "containers" && args[2] === "info") {
      reads.cliInfo += 1;
      return { exitCode: 0, stdout: JSON.stringify(detail), stderr: "" };
    }
    throw new Error(`unexpected verify command: ${args.join(" ")}`);
  };
  const readContainerRollout: NonNullable<RunnerImageReleaseRuntime["readContainerRollout"]> =
    (configPath, environment, summary, rawDetail) => readPlatformContainerRollout(
      configPath, environment, summary, rawDetail,
      async (args) => {
        const action = args[args.indexOf("containers") + 1];
        if (action === "list") {
          reads.cliList += 1;
          return { exitCode: 0, stdout: JSON.stringify([next]), stderr: "" };
        }
        if (action === "info") {
          reads.cliInfo += 1;
          return { exitCode: 0, stdout: JSON.stringify(detail), stderr: "" };
        }
        throw new Error(`unexpected rollout command: ${args.join(" ")}`);
      },
      async (path) => {
        if (path === `/containers/applications?name=${encodeURIComponent(APPLICATION_NAME)}`) {
          reads.nativeList += 1;
          return [reads.nativeList === 1 ? oldNative : newNative];
        }
        if (path === `/containers/applications/${APPLICATION_ID}/rollouts/${rolloutId}`) {
          reads.nativeRollout += 1;
          return rollout;
        }
        throw new Error(`unexpected native rollout path: ${path}`);
      },
    );
  return { command, readContainerRollout, reads };
}

function buildRuntime(
  input: Fixture,
  handler: (
    executable: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  observed?: string[][],
  localImageInspect:
    | Readonly<Record<string, unknown>>
    | ((args: readonly string[]) => {
        exitCode: number;
        stdout: string;
        stderr: string;
      }) = {
    Id: `sha256:${"d".repeat(64)}`,
    Descriptor: {
      digest: `sha256:${"d".repeat(64)}`,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    },
    Os: "linux",
    Architecture: "amd64",
  },
) {
  return {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    nonce: () => "01".repeat(16),
    accountId: "b".repeat(32),
    materializeSource: materializeFixtureSource,
    command: async (executable: string, args: readonly string[]) => {
      observed?.push([executable, ...args]);
      if (executable === "curl") {
        const output = args[args.indexOf("--output") + 1]!;
        const url = args.at(-1)!;
        writeFileSync(
          output,
          url.endsWith("_SHA256SUMS")
            ? `${OPENTOFU_SHA256}  tofu_1.12.5_linux_amd64.zip\n`
            : "sigstore material\n",
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (executable === "cosign") {
        return { exitCode: 0, stdout: "Verified OK\n", stderr: "" };
      }
      if (executable === "docker" && args[0] === "image") {
        if (typeof localImageInspect === "function") {
          return localImageInspect(args);
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify(localImageInspect),
          stderr: "",
        };
      }
      return handler(executable, args);
    },
  };
}

async function materializeFixtureSource(
  repositoryRoot: string,
  _commit: string,
  destination: string,
): Promise<void> {
  cpSync(repositoryRoot, destination, { recursive: true });
}

async function successfulPublicationCommand(
  _executable: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (args[0] === "buildx") return { exitCode: 0, stdout: "", stderr: "" };
  if (args[0] === "run" || args[0] === "exec") {
    return {
      exitCode: 0,
      stdout: `${RUNNER_BOOT_SMOKE_MARKER}\n`,
      stderr: "",
    };
  }
  if (args[0] === "rm" && args[1] === "--force") {
    return { exitCode: 0, stdout: "", stderr: "" };
  }
  if (args[1] === "containers" && args[2] === "push") {
    const localTag = args[3]!;
    const transportTag = localTag.slice(localTag.indexOf(":") + 1);
    return {
      exitCode: 0,
      stdout:
        `Pushed image: registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner:${transportTag}\n`,
      stderr: "",
    };
  }
  if (args[0] === "manifest") {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        Descriptor: {
          mediaType: "application/vnd.docker.distribution.manifest.v2+json",
          digest: `sha256:${"d".repeat(64)}`,
          platform: { os: "linux", architecture: "amd64" },
        },
        SchemaV2Manifest: {
          schemaVersion: 2,
          mediaType: "application/vnd.docker.distribution.manifest.v2+json",
          config: { digest: `sha256:${"f".repeat(64)}` },
        },
      }),
      stderr: "",
    };
  }
  throw new Error(`unexpected command: ${args.join(" ")}`);
}

function candidateLocalImageStore(metered = false) {
  const fixedTag = metered
    ? `takosumi-runner-hosted-metered-native-candidate:${COMMIT}`
    : `takosumi-runner-native-candidate:${COMMIT}`;
  const exactIdentity = {
    Id: `sha256:${"d".repeat(64)}`,
    Descriptor: {
      digest: `sha256:${"d".repeat(64)}`,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    },
    Os: "linux",
    Architecture: "amd64",
  } as const;
  const differentIdentity = {
    ...exactIdentity,
    Id: `sha256:${"e".repeat(64)}`,
    Descriptor: {
      ...exactIdentity.Descriptor,
      digest: `sha256:${"e".repeat(64)}`,
    },
  } as const;
  const tags = new Map<string, typeof exactIdentity | typeof differentIdentity>();
  let failNextTransportInspection = false;
  let swapBeforeCleanup = false;
  let fixedInspectionsAfterLoad = 0;
  let removals = 0;
  return {
    command(args: readonly string[]) {
      if (args[0] !== "image") {
        throw new Error(`unexpected Docker image command: ${args.join(" ")}`);
      }
      if (args[1] === "load") {
        tags.set(fixedTag, exactIdentity);
        fixedInspectionsAfterLoad = 0;
        return { exitCode: 0, stdout: "Loaded image\n", stderr: "" };
      }
      if (args[1] === "tag") {
        const identity = tags.get(args[2]!);
        if (!identity) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `No such image: ${args[2]}`,
          };
        }
        tags.set(args[3]!, identity);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[1] === "rm") {
        const target = args[2]!;
        if (!tags.has(target)) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `No such image: ${target}`,
          };
        }
        tags.delete(target);
        removals += 1;
        return { exitCode: 0, stdout: `Untagged: ${target}\n`, stderr: "" };
      }
      if (args[1] === "inspect") {
        const target = args[2]!;
        let identity = tags.get(target);
        if (target === fixedTag && identity) {
          fixedInspectionsAfterLoad += 1;
          if (swapBeforeCleanup && fixedInspectionsAfterLoad >= 2) {
            identity = differentIdentity;
            tags.set(target, identity);
          }
        }
        if (
          target.startsWith("takosumi-runner:r-") &&
          failNextTransportInspection
        ) {
          failNextTransportInspection = false;
          identity = differentIdentity;
        }
        return identity
          ? { exitCode: 0, stdout: JSON.stringify(identity), stderr: "" }
          : {
              exitCode: 1,
              stdout: "",
              stderr: `No such image: ${target}`,
            };
      }
      throw new Error(`unexpected Docker image command: ${args.join(" ")}`);
    },
    failNextTransportInspection() {
      failNextTransportInspection = true;
    },
    swapCandidateBeforeCleanup() {
      swapBeforeCleanup = true;
    },
    hasFixedTag() {
      return tags.has(fixedTag);
    },
    fixedTagIdentity() {
      return tags.get(fixedTag);
    },
    removals() {
      return removals;
    },
  };
}

async function successfulCandidatePublicationCommand(
  executable: string,
  args: readonly string[],
) {
  if (executable === "gh" && args[0] === "attestation") {
    return {
      exitCode: 0,
      stdout: JSON.stringify([
        {
          attestation: { bundle: "same-native-candidate-attestation" },
          verificationResult: { statement: { subject: [{}] } },
        },
      ]),
      stderr: "",
    };
  }
  return successfulPublicationCommand(executable, args);
}

function legacyLocalImageInspect() {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      Id: `sha256:${"d".repeat(64)}`,
      Descriptor: {
        digest: `sha256:${"d".repeat(64)}`,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
      },
      Os: "linux",
      Architecture: "amd64",
    }),
    stderr: "",
  };
}

function withLegacyLocalImageProof(
  handler: (
    executable: string,
    args: readonly string[],
    options?: Readonly<{ dockerConfig?: string }>,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
) {
  return async (
    executable: string,
    args: readonly string[],
    _cwd: string,
    options?: Readonly<{ dockerConfig?: string }>,
  ) =>
    executable === "docker" && args[0] === "image"
      ? legacyLocalImageInspect()
      : handler(executable, args, options);
}

async function bindDescriptorAwareAttemptThroughBuild(
  input: Fixture,
  journalRoot: string,
): Promise<void> {
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      ...buildRuntime(input, async (_executable, args) => {
        if (args[0] === "buildx") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "run" || args[0] === "exec" || args[0] === "rm") {
          return {
            exitCode: 0,
            stdout: `${RUNNER_BOOT_SMOKE_MARKER}\n`,
            stderr: "",
          };
        }
        if (args[1] === "containers" && args[2] === "push") {
          return { exitCode: 2, stdout: "", stderr: "simulated uncertain push" };
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      }),
      publicationJournalRoot: journalRoot,
    }),
  ).rejects.toThrow(
    "runner image publication outcome is incomplete; immutable digest evidence was not established",
  );
  const [attempt] = readFileSync(input.state, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)) as Array<{
      image: { localDescriptorDigest?: string };
    }>;
  expect(attempt?.image.localDescriptorDigest).toBe(`sha256:${"d".repeat(64)}`);
  expect(existsSync(publicationCoordinationPaths(journalRoot).locator)).toBeTrue();
}

test("staging accepts a clean pushed feature branch and records branch plus commit", async () => {
  const input = fixture();
  const record = await runRunnerImageRelease(buildOptions(input), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    nonce: () => "01".repeat(16),
  });
  expect(record).toMatchObject({
    operation: "build",
    status: "planned",
    source: { branch: "fix/TASK-0032-runner-image", commit: COMMIT },
  });
});

test("closed v1 publication pairs are accepted as an archival prefix for a new dry-run", async () => {
  const input = fixture();
  writePrivate(input.state, legacyPublicationPrefix(input));
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).resolves.toMatchObject({
    status: "planned",
    release: "release-1",
  });
});

test("archival history permits each pair's historical config path and predecessor image", async () => {
  const input = fixture();
  const records: unknown[] = [];
  for (let index = 1; index <= 4; index += 1) {
    const descriptor = String(index).repeat(64);
    const previous =
      `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${String(index + 4).repeat(64)}`;
    const attempt = legacyPublicationAttempt(input, {
      release: `historical-release-${index}`,
      transportTag: `historical-${index}`,
      configPath: `/tmp/historical-wrangler-${index}.toml`,
      previousImage: previous,
      localDescriptorDigest: `sha256:${descriptor}`,
      observedAt: `2026-08-27T01:0${index}:00.000Z`,
    });
    records.push(
      attempt,
      legacyPublicationResolution(attempt, {
        immutableRef:
          `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${descriptor}`,
        observedAt: `2026-08-27T01:0${index}:30.000Z`,
        buildObservedAt: `2026-08-27T01:0${index}:15.000Z`,
      }),
    );
  }
  writePrivate(input.state, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).resolves.toMatchObject({ status: "planned" });
});

test("archival history permits distinct publications that share one immutable digest", async () => {
  const input = fixture();
  const digest = `sha256:${"d".repeat(64)}`;
  const first = legacyPublicationAttempt(input, {
    release: "same-digest-release-1",
    transportTag: "same-digest-1",
    localDescriptorDigest: digest,
  });
  const second = legacyPublicationAttempt(input, {
    release: "same-digest-release-2",
    transportTag: "same-digest-2",
    localDescriptorDigest: digest,
    observedAt: "2026-08-27T00:02:00.000Z",
  });
  const records = [
    first,
    legacyPublicationResolution(first, { immutableRef: NEXT }),
    second,
    legacyPublicationResolution(second, {
      immutableRef: NEXT,
      observedAt: "2026-08-27T00:03:00.000Z",
      buildObservedAt: "2026-08-27T00:02:30.000Z",
    }),
  ];
  writePrivate(input.state, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).resolves.toMatchObject({ status: "planned" });
});

test("a complete v2 tail may retain an immutable digest already present in v1 history", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
  const records = legacyPublicationPrefix(input)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
  const descriptor = `sha256:${"d".repeat(64)}`;
  (records[0]!.image as Record<string, unknown>).localDescriptorDigest = descriptor;
  records[1]!.immutableRef = NEXT;
  (records[1]!.build as Record<string, unknown>).image = {
    ...(records[1]!.build as Record<string, unknown>).image as Record<string, unknown>,
    immutableRef: NEXT,
  };
  writePrivate(input.state, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
    }),
  ).resolves.toMatchObject({ status: "planned" });
});

test("execute appends only current v2 records after a closed v1 prefix", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const stateInode = await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
  const prefix = legacyPublicationPrefix(input);
  writePrivate(input.state, prefix);
  const before = readFileSync(input.state);
  expect(statSync(input.state).ino).toBe(stateInode);
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  const after = readFileSync(input.state);
  expect(statSync(input.state).ino).toBe(stateInode);
  expect(after.subarray(0, before.byteLength)).toEqual(before);
  const appended = new TextDecoder().decode(after.subarray(before.byteLength));
  const appendedRecords = appended.trim().split("\n").map((line) => JSON.parse(line));
  expect(appendedRecords.length).toBe(2);
  expect(appendedRecords.every((record) =>
    record.kind === "takosumi.runner-image-publication-state@v2"
  )).toBeTrue();
});

test("a legacy release cannot be reconciled or written as current evidence", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const stateInode = await bindEmptyPublicationJournalThroughFailedBuild(
    input,
    journalRoot,
  );
  rmSync(input.evidence);
  const prefix = legacyPublicationPrefix(input);
  writePrivate(input.state, prefix);
  const before = readFileSync(input.state);
  expect(statSync(input.state).ino).toBe(stateInode);
  let commands = 0;
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input),
        command: "reconcile",
        release: "legacy-release-1",
      },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        publicationJournalRoot: journalRoot,
        command: async () => {
          commands += 1;
          throw new Error("legacy reconciliation must not invoke Docker");
        },
      },
    ),
  ).rejects.toThrow("runner_image_publication_reconciliation_not_required");
  expect(commands).toBe(0);
  expect(readFileSync(input.state)).toEqual(before);
  expect(statSync(input.state).ino).toBe(stateInode);
  expect(existsSync(input.evidence)).toBeFalse();
});

test("a new publication cannot reuse a historical release alias", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
  writePrivate(input.state, legacyPublicationPrefix(input));
  let dockerCommands = 0;
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input, "staging", true), release: "legacy-release-1" },
      {
        ...buildRuntime(input, async () => {
          dockerCommands += 1;
          throw new Error("historical release alias reached Docker");
        }),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).rejects.toThrow("runner_image_publication_state_invalid");
  expect(dockerCommands).toBe(0);
});

test("a descriptorless reconciled published pair remains archival-valid through image-id fallback", async () => {
  const input = fixture();
  const attempt = legacyPublicationAttempt(input, { localDescriptorDigest: null });
  const resolution = legacyPublicationResolution(attempt, {
    immutableRef: NEXT,
    transportRef: attempt.image.transportRef,
    reconciledBy: {
      branch: "fix/TASK-0032-runner-image",
      commit: RECONCILER_COMMIT,
    },
  });
  writePrivate(input.state, `${JSON.stringify(attempt)}\n${JSON.stringify(resolution)}\n`);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).resolves.toMatchObject({ status: "planned" });
});

test("legacy prefix mutations are rejected before Docker or journal append", async () => {
  const cases: ReadonlyArray<Readonly<{
    name: string;
    mutate: (records: Array<Record<string, unknown>>, input: Fixture) => void;
  }>> = [
    {
      name: "resolution release relation",
      mutate: (records) => {
        records[1]!.release = "legacy-release-other";
      },
    },
    {
      name: "build source relation",
      mutate: (records) => {
        (records[1]!.build as Record<string, unknown>).source = {
          ...(records[1]!.build as Record<string, unknown>).source as Record<string, unknown>,
          commit: "b".repeat(40),
        };
      },
    },
    {
      name: "extra key",
      mutate: (records) => {
        records[0]!.unexpected = true;
      },
    },
    {
      name: "missing key",
      mutate: (records) => {
        delete (records[0]!.source as Record<string, unknown>).commit;
      },
    },
    {
      name: "orphan",
      mutate: (records) => {
        records.splice(1);
      },
    },
    {
      name: "duplicate pair",
      mutate: (records) => {
        records.push(records[0]!, records[1]!);
      },
    },
    {
      name: "nonprefix v1",
      mutate: (records, input) => {
        records.push(publicationAttempt(input), records[0]!);
      },
    },
    {
      name: "wrong scope",
      mutate: (records) => {
        (records[0]!.config as Record<string, unknown>).previousImage =
          `registry.cloudflare.com/${"c".repeat(32)}/takosumi-runner@sha256:${"1".repeat(64)}`;
      },
    },
    {
      name: "wrong transport repository",
      mutate: (records) => {
        (records[0]!.image as Record<string, unknown>).transportRef =
          `registry.cloudflare.com/${"c".repeat(32)}/takosumi-runner:legacy-1`;
      },
    },
    {
      name: "wrong immutable repository",
      mutate: (records) => {
        const wrong =
          `registry.cloudflare.com/${"c".repeat(32)}/takosumi-runner@sha256:${"1".repeat(64)}`;
        records[1]!.immutableRef = wrong;
        (records[1]!.build as Record<string, unknown>).image = {
          ...(records[1]!.build as Record<string, unknown>).image as Record<string, unknown>,
          immutableRef: wrong,
        };
      },
    },
    {
      name: "reconciled absence",
      mutate: (records) => {
        records[1]!.status = "reconciled-absent";
      },
    },
    {
      name: "missing nested build key",
      mutate: (records) => {
        delete ((records[1]!.build as Record<string, unknown>).source as Record<string, unknown>).commit;
      },
    },
    {
      name: "reconciler branch relation",
      mutate: (records) => {
        (records[1]!.build as Record<string, unknown>).reconciledBy = {
          branch: "main",
          commit: RECONCILER_COMMIT,
        };
      },
    },
    {
      name: "cross-generation release collision",
      mutate: (records, input) => {
        const current = publicationAttempt(input) as Record<string, unknown>;
        current.release = "legacy-release-1";
        records.push(current);
      },
    },
    {
      name: "cross-generation transport collision",
      mutate: (records, input) => {
        const current = publicationAttempt(input) as Record<string, unknown>;
        current.image = {
          ...(current.image as Record<string, unknown>),
          transportTag: "legacy-1",
          transportRef: (records[0]!.image as Record<string, unknown>).transportRef,
        };
        records.push(current);
      },
    },
  ];
  for (const entry of cases) {
    const input = fixture();
    const journalRoot = join(input.operator, "publication-locator");
    await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
    const records = legacyPublicationPrefix(input)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
    entry.mutate(records, input);
    writePrivate(input.state, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    const before = readFileSync(input.state);
    let dockerCommands = 0;
    await expect(
      runRunnerImageRelease(buildOptions(input, "staging", true), {
        ...buildRuntime(input, async () => {
          dockerCommands += 1;
          throw new Error(`${entry.name} reached Docker`);
        }),
        publicationJournalRoot: journalRoot,
      }),
    ).rejects.toThrow("runner_image_publication_state_invalid");
    expect(dockerCommands, entry.name).toBe(0);
    expect(readFileSync(input.state), entry.name).toEqual(before);
  }
});

test("staging rejects an unpushed or divergent current branch", async () => {
  const input = fixture();
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image", "d".repeat(40)),
    }),
  ).rejects.toThrow("pushed origin/fix/TASK-0032-runner-image");
});

test("production rejects a feature branch and accepts only pushed main", async () => {
  const input = fixture(PREVIOUS, undefined, "takosumi");
  await expect(
    runRunnerImageRelease(buildOptions(input, "production"), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow(
    "not the default branch main",
  );
  await expect(
    runRunnerImageRelease(buildOptions(input, "production"), {
      repositoryRoot: input.repository,
      git: gitFor("main"),
      nonce: () => "01".repeat(16),
    }),
  ).resolves.toMatchObject({ status: "planned", environment: "production" });
});

test("release refuses dirty, detached, and absent origin refs", async () => {
  const input = fixture();
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: async (root, args) =>
        args[0] === "status"
          ? " M runner/Dockerfile"
          : gitFor("fix/TASK-0032-runner-image")(root, args),
    }),
  ).rejects.toThrow("must be clean");
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: async (root, args) =>
        args.join(" ") === "branch --show-current"
          ? ""
          : gitFor("fix/TASK-0032-runner-image")(root, args),
    }),
  ).rejects.toThrow("attached branch");
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: async (root, args) => {
        if (args[0] === "ls-remote") throw new Error("missing");
        return gitFor("fix/TASK-0032-runner-image")(root, args);
      },
    }),
  ).rejects.toThrow("pushed origin/fix/TASK-0032-runner-image");
});

test("release rejects either source path in the realized config", async () => {
  const input = fixture();
  for (const source of [
    input.configSource.replace(
      'name = "takosumi-staging"',
      `name = "takosumi-staging"\nmain = ${JSON.stringify(join(input.repository, "deploy/platform/entry-worker.ts"))}`,
    ),
    input.configSource.replace(
      'name = "takosumi-staging"',
      `name = "takosumi-staging"\n"main" = ${JSON.stringify(join(input.repository, "deploy/platform/entry-worker.ts"))}`,
    ),
    input.configSource.replace(
      "[assets]",
      `[assets]\ndirectory = ${JSON.stringify(join(input.repository, "dashboard/dist"))}`,
    ),
    input.configSource.replace(
      "[assets]",
      `[assets]\n"directory" = ${JSON.stringify(join(input.repository, "dashboard/dist"))}`,
    ),
    input.configSource.replace(
      "[assets]",
      `assets.directory = ${JSON.stringify(join(input.repository, "dashboard/dist"))}`,
    ),
  ]) {
    writeFileSync(input.config, source);
    await expect(
      runRunnerImageRelease(buildOptions(input), {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
      }),
    ).rejects.toThrow("platform_worker_release_config_declares_source_path");
  }
});

test("release dry-run requires an assets table for its derived projection", async () => {
  const input = fixture();
  writeFileSync(input.config, input.configSource.replace("[assets]\n", ""));
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("platform_worker_release_sealed_config_invalid");
});

test("release shares the exact repository/commit pin and reserves its inode from outputs", async () => {
  const input = fixture();
  writeSourcePin(input.sourcePin, "8".repeat(40));
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("platform_worker_release_source_pin_mismatch");

  writeSourcePin(input.sourcePin, COMMIT);
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), evidence: input.sourcePin },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
      },
    ),
  ).rejects.toThrow("runner_image_release_path_alias");

  const alias = join(input.operator, "source-pin-alias.json");
  linkSync(input.sourcePin, alias);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("platform_worker_release_source_pin_invalid");

  rmSync(alias);
  const physicalPin = join(input.operator, "physical-source-pin.json");
  renameSync(input.sourcePin, physicalPin);
  symlinkSync(physicalPin, input.sourcePin);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("platform_worker_release_source_pin_invalid");
});

test("public CLI exposes build and read-only verify, never activate", () => {
  expect(
    parseRunnerImageReleaseArgs([
      "build",
      "--config",
      "/private/wrangler.toml",
      "--environment",
      "staging",
      "--release",
      "release-1",
      "--evidence",
      "/private/build.jsonl",
      "--state",
      "/private/publication-state.jsonl",
    ]),
  ).toMatchObject({ command: "build", release: "release-1", execute: false });
  expect(
    parseRunnerImageReleaseArgs([
      "verify",
      "--config",
      "/private/wrangler.toml",
      "--environment",
      "staging",
      "--release",
      "release-1",
      "--evidence",
      "/private/verify.jsonl",
      "--build-evidence",
      "/private/build.jsonl",
      "--platform-evidence",
      "/private/platform.json",
    ]),
  ).toMatchObject({ command: "verify", execute: false });
  expect(
    parseRunnerImageReleaseArgs([
      "reconcile",
      "--config",
      "/private/wrangler.toml",
      "--environment",
      "staging",
      "--release",
      "release-1",
      "--evidence",
      "/private/build.jsonl",
      "--state",
      "/private/publication-state.jsonl",
    ]),
  ).toMatchObject({ command: "reconcile", execute: false });
  const recoveryArgs = [
    "recover-journal",
    "--config",
    "/private/wrangler.toml",
    "--environment",
    "staging",
    "--release",
    "journal-recovery-1",
    "--evidence",
    "/private/recovery.jsonl",
    "--state",
    "/private/publication-state.jsonl",
    "--review",
    "operator:recovery-reviewer",
  ] as const;
  expect(() => parseRunnerImageReleaseArgs(recoveryArgs)).toThrow(
    "recover-journal requires --execute",
  );
  expect(parseRunnerImageReleaseArgs([...recoveryArgs, "--execute"]))
    .toMatchObject({
      command: "recover-journal",
      execute: true,
      review: "operator:recovery-reviewer",
    });
  expect(() => parseRunnerImageReleaseArgs(["activate"])).toThrow();
  expect(() =>
    parseRunnerImageReleaseArgs([
      "build",
      "--config",
      "/private/wrangler.toml",
      "--environment",
      "staging",
      "--release",
      "release-1",
      "--evidence",
      "/private/build.jsonl",
      "--state",
      "/private/publication-state.jsonl",
      "--execute",
    ]),
  ).toThrow("--execute requires --review");

  expect(
    parseRunnerImageReleaseArgs([
      "build",
      "--config",
      "/private/wrangler.toml",
      "--environment",
      "staging",
      "--release",
      "release-1",
      "--evidence",
      "/private/build.jsonl",
      "--state",
      "/private/publication-state.jsonl",
      "--candidate-image",
      "/private/runner-image.tar",
      "--candidate-record",
      "/private/candidate.json",
      "--candidate-attestation",
      "/private/attestation.jsonl",
      "--review",
      "operator:builder",
      "--execute",
    ]),
  ).toMatchObject({
    candidateImage: "/private/runner-image.tar",
    candidateRecord: "/private/candidate.json",
    candidateAttestation: "/private/attestation.jsonl",
  });
  for (const extra of [
    ["--candidate-image", "/private/runner-image.tar"],
    [
      "--candidate-image",
      "/private/runner-image.tar",
      "--candidate-record",
      "/private/candidate.json",
    ],
  ]) {
    expect(() =>
      parseRunnerImageReleaseArgs([
        "build",
        "--config",
        "/private/wrangler.toml",
        "--environment",
        "staging",
        "--release",
        "release-1",
        "--evidence",
        "/private/build.jsonl",
        "--state",
        "/private/publication-state.jsonl",
        "--review",
        "operator:builder",
        "--execute",
        ...extra,
      ]),
    ).toThrow("candidate image, record, and attestation are required together");
  }
  expect(() =>
    parseRunnerImageReleaseArgs([
      "verify",
      "--config",
      "/private/wrangler.toml",
      "--environment",
      "staging",
      "--release",
      "release-1",
      "--evidence",
      "/private/verify.jsonl",
      "--build-evidence",
      "/private/build.jsonl",
      "--platform-evidence",
      "/private/platform.json",
      "--candidate-image",
      "/private/runner-image.tar",
      "--candidate-record",
      "/private/candidate.json",
      "--candidate-attestation",
      "/private/attestation.jsonl",
    ]),
  ).toThrow("candidate inputs are accepted only by executing build");
});

test("staging-code evidence is opt-in for standard staging verification only", async () => {
  const args = [
    "verify", "--staging-code",
    "--config", "/private/wrangler.toml",
    "--environment", "staging",
    "--release", "release-1",
    "--build-evidence", "/private/build.jsonl",
    "--platform-evidence", "/private/platform.json",
    "--evidence", "/private/verify.jsonl",
  ];
  expect(parseRunnerImageReleaseArgs(args)).toMatchObject({ stagingCode: true, execute: false });
  expect(() => parseRunnerImageReleaseArgs(args.map((arg) => arg === "staging" ? "production" : arg)))
    .toThrow("--staging-code requires standard staging verify");
  expect(() => parseRunnerImageReleaseArgs([...args, "--profile", "hosted-metered-v1"]))
    .toThrow("--staging-code requires standard staging verify");
  const input = fixture(NEXT);
  await expect(runRunnerImageRelease({
    ...verifyOptions(input),
    environment: "production",
    stagingCode: true,
  })).rejects.toThrow("--staging-code requires standard staging verify");
  await expect(runRunnerImageRelease({
    ...buildOptions(input),
    stagingCode: true,
  })).rejects.toThrow("--staging-code requires standard staging verify");
});

test("evidence stays external, physical, and exactly mode 0600", async () => {
  const input = fixture();
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), evidence: join(input.repository, "evidence.jsonl") },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
      },
    ),
  ).rejects.toThrow("outside source repositories");
  writeFileSync(input.evidence, "", { mode: 0o644 });
  chmodSync(input.evidence, 0o644);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("mode must be exactly 0600");
  rmSync(input.evidence);
  symlinkSync(join(input.operator, "elsewhere"), input.evidence);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("physical file");
});

test("evidence and publication state reject any Git worktree, hardlink, or inode swap", async () => {
  const input = fixture();
  mkdirSync(join(input.operator, ".git"));
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("outside every Git worktree");
  rmSync(join(input.operator, ".git"), { recursive: true });

  writePrivate(input.state, "");
  const linked = join(input.operator, "linked-state.jsonl");
  linkSync(input.state, linked);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("exactly one link");
});

test("release outputs cannot alias config or input evidence through paths or inodes", async () => {
  for (const aliasKind of ["exact", "symlink-parent"] as const) {
    const input = fixture();
    chmodSync(input.config, 0o600);
    const configBytes = readFileSync(input.config);
    let evidence = input.config;
    if (aliasKind === "symlink-parent") {
      const aliasRoot = join(dirname(input.operator), "operator-alias");
      symlinkSync(input.operator, aliasRoot, "dir");
      evidence = join(aliasRoot, basename(input.config));
    }
    const journalRoot = join(input.operator, `coordination-${aliasKind}`);
    let materializations = 0;
    await expect(
      runRunnerImageRelease(
        { ...buildOptions(input, "staging", true), evidence },
        {
          repositoryRoot: input.repository,
          git: gitFor("fix/TASK-0032-runner-image"),
          accountId: "b".repeat(32),
          publicationJournalRoot: journalRoot,
          materializeSource: async () => {
            materializations += 1;
            throw new Error("must fail before materialization");
          },
        },
      ),
    ).rejects.toThrow("runner_image_release_path_alias");
    expect(readFileSync(input.config)).toEqual(configBytes);
    expect(materializations).toBe(0);
    expect(existsSync(journalRoot)).toBeFalse();
  }

  const hardlinked = fixture();
  chmodSync(hardlinked.config, 0o600);
  const original = readFileSync(hardlinked.config);
  linkSync(hardlinked.config, hardlinked.evidence);
  await expect(
    runRunnerImageRelease(buildOptions(hardlinked, "staging", true), {
      repositoryRoot: hardlinked.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      accountId: "b".repeat(32),
    }),
  ).rejects.toThrow(/single-link physical file|runner_image_release_path_alias/);
  expect(readFileSync(hardlinked.config)).toEqual(original);

  const verification = fixture(NEXT);
  writeBuildEvidence(verification);
  writePlatformEvidence(verification);
  const aliasRoot = join(dirname(verification.operator), "verify-operator-alias");
  symlinkSync(verification.operator, aliasRoot, "dir");
  await expect(
    runRunnerImageRelease(
      {
        ...verifyOptions(verification, false),
        evidence: join(aliasRoot, basename(verification.buildEvidence)),
      },
      {
        repositoryRoot: verification.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
      },
    ),
  ).rejects.toThrow("runner_image_release_path_alias");
});

test("terminal evidence cannot alias deterministic publication coordination", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-coordination");
  mkdirSync(journalRoot, { mode: 0o700 });
  const paths = publicationCoordinationPaths(journalRoot);
  const sentinel = "locator-sentinel\n";
  writePrivate(paths.locator, sentinel);

  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: paths.locator,
      },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        accountId: "c".repeat(32),
        publicationJournalRoot: journalRoot,
        command: async () => {
          throw new Error("must fail before any command");
        },
      },
    ),
  ).rejects.toThrow("runner_image_release_path_alias");
  expect(readFileSync(paths.locator, "utf8")).toBe(sentinel);
  expect(existsSync(paths.lock)).toBeFalse();
});

test("release state and evidence reject every deterministic lock alias before mutation", async () => {
  const cases = [
    {
      name: "state equals evidence",
      paths(input: Fixture, _lock: string, _pending: string) {
        return { evidence: input.evidence, state: input.evidence, sentinel: input.evidence };
      },
    },
    {
      name: "evidence equals lock",
      paths(input: Fixture, lock: string, _pending: string) {
        return { evidence: lock, state: input.state, sentinel: lock };
      },
    },
    {
      name: "state equals lock",
      paths(input: Fixture, lock: string, _pending: string) {
        return { evidence: input.evidence, state: lock, sentinel: lock };
      },
    },
    {
      name: "evidence occupies pending-lock namespace",
      paths(input: Fixture, _lock: string, pending: string) {
        return { evidence: pending, state: input.state, sentinel: pending };
      },
    },
    {
      name: "state occupies pending-lock namespace",
      paths(input: Fixture, _lock: string, pending: string) {
        return { evidence: input.evidence, state: pending, sentinel: pending };
      },
    },
  ] as const;

  for (const entry of cases) {
    const input = fixture();
    const journalRoot = join(input.operator, `coordination-${entry.name.replaceAll(" ", "-")}`);
    mkdirSync(journalRoot, { mode: 0o700 });
    const coordination = publicationCoordinationPaths(journalRoot);
    const pending = `${coordination.lock}.pending-${process.pid}-${"a".repeat(32)}`;
    const paths = entry.paths(input, coordination.lock, pending);
    const sentinel = `${entry.name}\n`;
    writePrivate(paths.sentinel, sentinel);
    const configBytes = readFileSync(input.config);
    let materializations = 0;
    let commands = 0;

    await expect(
      runRunnerImageRelease(
        {
          ...buildOptions(input, "staging", true),
          evidence: paths.evidence,
          state: paths.state,
        },
        {
          repositoryRoot: input.repository,
          git: gitFor("fix/TASK-0032-runner-image"),
          accountId: "b".repeat(32),
          publicationJournalRoot: journalRoot,
          materializeSource: async () => {
            materializations += 1;
            throw new Error("must fail before source materialization");
          },
          command: async () => {
            commands += 1;
            throw new Error("must fail before provider command");
          },
        },
      ),
    ).rejects.toThrow("runner_image_release_path_alias");
    expect(readFileSync(paths.sentinel, "utf8")).toBe(sentinel);
    expect(readFileSync(input.config)).toEqual(configBytes);
    expect(materializations).toBe(0);
    expect(commands).toBe(0);
  }
});

test("an unresolved publication blocks every later nonce until exact read-only reconciliation", async () => {
  const input = fixture();
  writePrivate(
    input.state,
    `${JSON.stringify(publicationAttempt(input))}\n`,
  );
  let nonceCalls = 0;
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      accountId: "b".repeat(32),
      nonce: () => {
        nonceCalls += 1;
        return "02".repeat(16);
      },
      command: async () => {
        throw new Error("must not invoke a child command");
      },
    }),
  ).rejects.toThrow("runner_image_publication_journal_unbound");
  expect(nonceCalls).toBe(0);

  const pullAuthCalls: Array<{ registry: string; config: string }> = [];
  const reconciled = await runRunnerImageRelease(
    {
      ...buildOptions(input),
      command: "reconcile",
    },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      materializeSource: materializeFixtureSource,
      registryPullAuth: async (registry: string, config: string) => {
        pullAuthCalls.push({ registry, config });
      },
      command: withLegacyLocalImageProof(async (_executable, args, commandOptions) => {
        expect(args).toEqual(["manifest", "inspect", "--verbose", TRANSPORT_REF]);
        expect(commandOptions?.dockerConfig).toBe(pullAuthCalls[0]?.config);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Descriptor: {
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              digest: `sha256:${"d".repeat(64)}`,
              platform: { architecture: "amd64", os: "linux" },
            },
            SchemaV2Manifest: {
              schemaVersion: 2,
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              config: { digest: `sha256:${"f".repeat(64)}` },
            },
          }),
          stderr: "",
        };
      }),
    },
  );
  expect(pullAuthCalls).toHaveLength(1);
  expect(pullAuthCalls[0]!.registry).toBe("registry.cloudflare.com");
  expect(reconciled).toMatchObject({ status: "published", image: { immutableRef: NEXT } });
});

test("initial journal adoption refuses an explicit descriptor without binding or mutating it", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const coordination = publicationCoordinationPaths(journalRoot);
  writePrivate(
    input.state,
    `${JSON.stringify(publicationAttempt(input, {
      localDescriptorDigest: `sha256:${"d".repeat(64)}`,
    }))}\n`,
  );
  const beforeBytes = readFileSync(input.state);
  const before = statSync(input.state, { bigint: true });
  let materializations = 0;
  let commands = 0;

  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        publicationJournalRoot: journalRoot,
        materializeSource: async () => {
          materializations += 1;
          throw new Error("unbound explicit attempt must not materialize");
        },
        command: async () => {
          commands += 1;
          throw new Error("unbound explicit attempt must not inspect images");
        },
      },
    ),
  ).rejects.toThrow("runner_image_publication_journal_adoption_invalid");

  const after = statSync(input.state, { bigint: true });
  expect(readFileSync(input.state)).toEqual(beforeBytes);
  expect({
    dev: after.dev,
    ino: after.ino,
    mode: after.mode,
    nlink: after.nlink,
    size: after.size,
  }).toEqual({
    dev: before.dev,
    ino: before.ino,
    mode: before.mode,
    nlink: before.nlink,
    size: before.size,
  });
  expect(existsSync(coordination.locator)).toBeFalse();
  expect(existsSync(coordination.lock)).toBeFalse();
  expect(materializations).toBe(0);
  expect(commands).toBe(0);
});

test("a pushed descendant tool reconciles the exact archived attempt under the journal lock", async () => {
  const input = fixture();
  writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
  const attempt = publicationAttempt(input);
  writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
  writeFileSync(
    join(input.repository, "runner", "Dockerfile"),
    `${DOCKERFILE}# current reconciliation tool changed this file\n`,
  );
  let lockLinked = false;
  const operations: string[] = [];

  const reconciled = await runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image", {
        head: RECONCILER_COMMIT,
        originCommit: RECONCILER_COMMIT,
        remoteCommit: RECONCILER_COMMIT,
      }),
      publicationLockHook: async (phase) => {
        if (phase === "linked") lockLinked = true;
      },
      materializeSource: async (repositoryRoot, commit, destination) => {
        expect(lockLinked).toBe(true);
        expect(commit).toBe(COMMIT);
        operations.push("materialize");
        cpSync(repositoryRoot, destination, { recursive: true });
        writeFileSync(join(destination, "runner", "Dockerfile"), DOCKERFILE);
      },
      command: async (executable, args) => {
        expect(lockLinked).toBe(true);
        expect(executable).toBe("docker");
        if (args[0] === "image") {
          operations.push("local-inspect");
          return legacyLocalImageInspect();
        }
        expect(args).toEqual(["manifest", "inspect", "--verbose", TRANSPORT_REF]);
        operations.push("remote-readback");
        return successfulPublicationCommand(executable, args);
      },
    },
  );

  expect(operations).toEqual([
    "local-inspect",
    "materialize",
    "local-inspect",
    "remote-readback",
  ]);
  expect(reconciled).toMatchObject({
    status: "published",
    source: {
      branch: attempt.source.branch,
      repository: REPOSITORY,
      commit: attempt.source.commit,
      authoritySha256: sourceAuthorityDigest(REPOSITORY, COMMIT),
      dockerfileSha256: attempt.source.dockerfileSha256,
      buildContextSha256: attempt.source.buildContextSha256,
    },
    reconciledBy: {
      branch: "fix/TASK-0032-runner-image",
      repository: REPOSITORY,
      commit: RECONCILER_COMMIT,
      authoritySha256: sourceAuthorityDigest(REPOSITORY, RECONCILER_COMMIT),
    },
    image: { immutableRef: NEXT },
    review: attempt.review,
  });
  expect(reconciled).not.toHaveProperty("runtimeInputPlanProof");
});

test("historical reconciliation rejects untrusted current or attempt Git history before archive or readback", async () => {
  const branch = "fix/TASK-0032-runner-image";
  const trusted = {
    head: RECONCILER_COMMIT,
    originCommit: RECONCILER_COMMIT,
    remoteCommit: RECONCILER_COMMIT,
  } as const;
  const cases: ReadonlyArray<{
    name: string;
    attemptBranch?: string;
    attemptRepository?: string;
    git: Parameters<typeof gitFor>[1];
    error: string;
  }> = [
    {
      name: "different branch",
      attemptBranch: "other-branch",
      git: trusted,
      error: "runner_image_publication_reconciliation_identity_mismatch",
    },
    {
      name: "different repository",
      attemptRepository: "https://example.invalid/other/takosumi.git",
      git: trusted,
      error: "runner_image_publication_reconciliation_identity_mismatch",
    },
    {
      name: "unpushed reconciliation tool",
      git: { ...trusted, remoteCommit: "8".repeat(40) },
      error: `must equal pushed origin/${branch}`,
    },
    {
      name: "missing historical commit",
      git: { ...trusted, missingCommits: [COMMIT] },
      error: "runner_image_publication_attempt_history_invalid",
    },
    {
      name: "rewritten historical object",
      git: {
        ...trusted,
        resolvedCommits: { [COMMIT]: "7".repeat(40) },
      },
      error: "runner_image_publication_attempt_history_invalid",
    },
    {
      name: "non-ancestor or shallow history",
      git: {
        ...trusted,
        nonAncestorPairs: [`${COMMIT}:${RECONCILER_COMMIT}`],
      },
      error: "runner_image_publication_attempt_history_invalid",
    },
    {
      name: "replace ref",
      git: { ...trusted, replaceRefs: "refs/replace/aaaaaaaa" },
      error: "runner_image_git_replace_refs_forbidden",
    },
  ];

  for (const scenario of cases) {
    const input = fixture();
    writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
    const attempt = publicationAttempt(input, {
      ...(scenario.attemptBranch ? { branch: scenario.attemptBranch } : {}),
      ...(scenario.attemptRepository
        ? { repository: scenario.attemptRepository }
        : {}),
    });
    writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
    let materializations = 0;
    let readbacks = 0;
    await expect(
      runRunnerImageRelease(
        { ...buildOptions(input), command: "reconcile" },
        {
          repositoryRoot: input.repository,
          git: gitFor(branch, scenario.git),
          materializeSource: async () => {
            materializations += 1;
          },
          command: withLegacyLocalImageProof(async () => {
            readbacks += 1;
            throw new Error("untrusted history reached readback");
          }),
        },
      ),
      scenario.name,
    ).rejects.toThrow(scenario.error);
    expect(materializations, scenario.name).toBe(0);
    expect(readbacks, scenario.name).toBe(0);
  }
});

test("historical reconciliation requires the archived Dockerfile and full source seal", async () => {
  for (const mismatch of ["dockerfile", "context"] as const) {
    const input = fixture();
    writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
    const attempt = publicationAttempt(input);
    writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
    let readbacks = 0;

    await expect(
      runRunnerImageRelease(
        { ...buildOptions(input), command: "reconcile" },
        {
          repositoryRoot: input.repository,
          git: gitFor("fix/TASK-0032-runner-image", {
            head: RECONCILER_COMMIT,
            originCommit: RECONCILER_COMMIT,
            remoteCommit: RECONCILER_COMMIT,
          }),
          materializeSource: async (repositoryRoot, commit, destination) => {
            await materializeFixtureSource(repositoryRoot, commit, destination);
            if (mismatch === "dockerfile") {
              writeFileSync(
                join(destination, "runner", "Dockerfile"),
                `${DOCKERFILE}# historical bytes changed\n`,
              );
            } else {
              writeFileSync(join(destination, "unrecorded-source.txt"), "changed\n");
            }
          },
          command: withLegacyLocalImageProof(async () => {
            readbacks += 1;
            throw new Error("mismatched archive reached remote readback");
          }),
        },
      ),
      mismatch,
    ).rejects.toThrow("runner_image_historical_source_mismatch");
    expect(readbacks, mismatch).toBe(0);
  }
});

test("historical reconciliation archives with replace objects disabled and keeps archive failure unresolved", async () => {
  const input = fixture();
  writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
  const attempt = publicationAttempt(input);
  writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
  let archiveCalls = 0;
  let otherCommands = 0;

  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image", {
          head: RECONCILER_COMMIT,
          originCommit: RECONCILER_COMMIT,
          remoteCommit: RECONCILER_COMMIT,
        }),
        command: withLegacyLocalImageProof(async (executable, args) => {
          if (executable === "git") {
            archiveCalls += 1;
            expect(args.slice(0, 3)).toEqual([
              "--no-replace-objects",
              "archive",
              "--format=tar",
            ]);
            expect(args.at(-1)).toBe(COMMIT);
            return { exitCode: 128, stdout: "", stderr: "missing archive object" };
          }
          otherCommands += 1;
          throw new Error("archive failure reached another command");
        }),
      },
    ),
  ).rejects.toThrow("git --no-replace-objects archive --format=tar failed");
  expect(archiveCalls).toBe(1);
  expect(otherCommands).toBe(0);
  expect(readFileSync(input.state, "utf8").trim().split("\n")).toHaveLength(1);
});

test("historical reconciliation keeps config path, bytes, previous image, and transport repository exact", async () => {
  const differentPrevious =
    `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${"e".repeat(64)}`;
  const differentTransport =
    `registry.cloudflare.com/${"c".repeat(32)}/takosumi-runner:${TRANSPORT_TAG}`;
  for (const drift of ["path", "bytes", "previous-image", "transport"] as const) {
    const input = fixture();
    writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
    const attempt = publicationAttempt(input, {
      ...(drift === "path"
        ? { configPath: join(input.operator, "other-wrangler.toml") }
        : {}),
      ...(drift === "previous-image" ? { previousImage: differentPrevious } : {}),
      ...(drift === "transport" ? { transportRef: differentTransport } : {}),
    });
    writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
    if (drift === "bytes") {
      writeFileSync(input.config, `${input.configSource}# current config drift\n`);
    }
    let materializations = 0;
    let readbacks = 0;

    await expect(
      runRunnerImageRelease(
        { ...buildOptions(input), command: "reconcile" },
        {
          repositoryRoot: input.repository,
          git: gitFor("fix/TASK-0032-runner-image", {
            head: RECONCILER_COMMIT,
            originCommit: RECONCILER_COMMIT,
            remoteCommit: RECONCILER_COMMIT,
          }),
          materializeSource: async () => {
            materializations += 1;
          },
          command: withLegacyLocalImageProof(async () => {
            readbacks += 1;
            throw new Error("identity drift reached readback");
          }),
        },
      ),
      drift,
    ).rejects.toThrow("runner_image_publication_reconciliation_identity_mismatch");
    expect(materializations, drift).toBe(0);
    expect(readbacks, drift).toBe(0);
  }
});

test("historical reconciliation revalidates external config bytes after archive materialization", async () => {
  const input = fixture();
  writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
  const attempt = publicationAttempt(input);
  writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
  let readbacks = 0;
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image", {
          head: RECONCILER_COMMIT,
          originCommit: RECONCILER_COMMIT,
          remoteCommit: RECONCILER_COMMIT,
        }),
        materializeSource: async (repositoryRoot, commit, destination) => {
          await materializeFixtureSource(repositoryRoot, commit, destination);
          writeFileSync(input.config, `${input.configSource}# raced config bytes\n`);
        },
        command: withLegacyLocalImageProof(async () => {
          readbacks += 1;
          return successfulPublicationCommand("docker", [
            "manifest",
            "inspect",
            "--verbose",
            TRANSPORT_REF,
          ]);
        }),
      },
    ),
  ).rejects.toThrow("runner_image_publication_reconciliation_identity_mismatch");
  expect(readbacks).toBe(0);
});

test("historical reconciliation leaves the attempt unresolved when the remote descriptor differs", async () => {
  const input = fixture();
  writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
  const attempt = publicationAttempt(input);
  writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image", {
          head: RECONCILER_COMMIT,
          originCommit: RECONCILER_COMMIT,
          remoteCommit: RECONCILER_COMMIT,
        }),
        materializeSource: materializeFixtureSource,
        command: withLegacyLocalImageProof(async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            Descriptor: {
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              digest: `sha256:${"e".repeat(64)}`,
              platform: { architecture: "amd64", os: "linux" },
            },
            SchemaV2Manifest: {
              schemaVersion: 2,
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              config: { digest: `sha256:${"f".repeat(64)}` },
            },
          }),
          stderr: "",
        })),
      },
    ),
  ).rejects.toThrow("runner_image_remote_content_mismatch");
  expect(readFileSync(input.state, "utf8").trim().split("\n")).toHaveLength(1);
});

test("a recovered historical build remains unproven on the trusted reconciler commit", async () => {
  const input = fixture();
  writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
  const attempt = publicationAttempt(input);
  writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
  writeFileSync(
    join(input.repository, "runner", "Dockerfile"),
    `${DOCKERFILE}# reconciler-only tool change\n`,
  );
  const trustedGit = gitFor("fix/TASK-0032-runner-image", {
    head: RECONCILER_COMMIT,
    originCommit: RECONCILER_COMMIT,
    remoteCommit: RECONCILER_COMMIT,
  });
  const reconciled = await runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: trustedGit,
      materializeSource: async (repositoryRoot, commit, destination) => {
        await materializeFixtureSource(repositoryRoot, commit, destination);
        writeFileSync(join(destination, "runner", "Dockerfile"), DOCKERFILE);
      },
      command: withLegacyLocalImageProof(successfulPublicationCommand),
    },
  );
  expect(reconciled).toMatchObject({
    source: {
      repository: REPOSITORY,
      commit: COMMIT,
      authoritySha256: sourceAuthorityDigest(REPOSITORY, COMMIT),
    },
    reconciledBy: {
      repository: REPOSITORY,
      commit: RECONCILER_COMMIT,
      authoritySha256: sourceAuthorityDigest(REPOSITORY, RECONCILER_COMMIT),
    },
  });
  writePrivate(input.buildEvidence, `${JSON.stringify(reconciled)}\n`);
  const activatedConfig = realizedConfig(
    input.repository,
    input.operator,
    NEXT,
  );
  writeFileSync(input.config, activatedConfig);
  writePlatformEvidence(input, {
    sourceCommit: RECONCILER_COMMIT,
    configSha256: sha256(activatedConfig),
  });
  const readback = verificationCommand();

  await expect(
    runRunnerImageRelease(verifyOptions(input), {
      repositoryRoot: input.repository,
      git: trustedGit,
      command: readback.command,
      wait: async () => undefined,
    }),
  ).rejects.toThrow("runner_image_runtime_input_plan_proof_required");
  expect(readback.calls).toEqual([]);
});

test("legacy reconciliation proves the recorded Docker Id through the exact local tag before remote readback", async () => {
  const input = fixture();
  writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
  const journalRoot = join(input.operator, "publication-locator");
  const coordination = publicationCoordinationPaths(journalRoot);
  const attempt = publicationAttempt(input, { localDescriptorDigest: null });
  writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
  const operations: string[] = [];

  const reconciled = await runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image", {
        head: RECONCILER_COMMIT,
        originCommit: RECONCILER_COMMIT,
        remoteCommit: RECONCILER_COMMIT,
      }),
      publicationJournalRoot: journalRoot,
      materializeSource: async (repositoryRoot, commit, destination) => {
        expect(commit).toBe(COMMIT);
        operations.push("materialize");
        await materializeFixtureSource(repositoryRoot, commit, destination);
      },
      command: async (executable, args) => {
        expect(executable).toBe("docker");
        if (args[0] === "image") {
          expect(args).toEqual([
            "image",
            "inspect",
            `takosumi-runner:${TRANSPORT_TAG}`,
            "--format",
            "{{json .}}",
          ]);
          operations.push("local-inspect");
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Id: `sha256:${"d".repeat(64)}`,
              Descriptor: {
                digest: `sha256:${"d".repeat(64)}`,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
              },
              Os: "linux",
              Architecture: "amd64",
            }),
            stderr: "",
          };
        }
        expect(args).toEqual(["manifest", "inspect", "--verbose", TRANSPORT_REF]);
        operations.push("remote-readback");
        return successfulPublicationCommand(executable, args);
      },
    },
  );

  expect(operations).toEqual([
    "local-inspect",
    "materialize",
    "local-inspect",
    "remote-readback",
  ]);
  expect(reconciled).toMatchObject({
    status: "published",
    source: { commit: COMMIT },
    reconciledBy: { commit: RECONCILER_COMMIT },
    image: { immutableRef: NEXT },
  });
  expect(existsSync(coordination.locator)).toBeTrue();
  expect(existsSync(coordination.lock)).toBeFalse();
});

test("legacy reconciliation stays unresolved when the exact local tag is absent or has different identity", async () => {
  const identities: Array<
    | null
    | Readonly<{ imageId: string; descriptorDigest: string }>
  > = [
    null,
    {
      imageId: `sha256:${"e".repeat(64)}`,
      descriptorDigest: `sha256:${"d".repeat(64)}`,
    },
    {
      imageId: `sha256:${"d".repeat(64)}`,
      descriptorDigest: `sha256:${"e".repeat(64)}`,
    },
  ];
  for (const identity of identities) {
    const input = fixture();
    writeSourcePin(input.sourcePin, RECONCILER_COMMIT);
    const journalRoot = join(input.operator, "publication-locator");
    const coordination = publicationCoordinationPaths(journalRoot);
    const attempt = publicationAttempt(input, { localDescriptorDigest: null });
    writePrivate(input.state, `${JSON.stringify(attempt)}\n`);
    let remoteReadbacks = 0;

    const reconciliation = runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image", {
          head: RECONCILER_COMMIT,
          originCommit: RECONCILER_COMMIT,
          remoteCommit: RECONCILER_COMMIT,
        }),
        materializeSource: materializeFixtureSource,
        publicationJournalRoot: journalRoot,
        command: async (_executable, args) => {
          if (args[0] !== "image") {
            remoteReadbacks += 1;
            throw new Error("remote readback must not follow failed local proof");
          }
          if (identity === null) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: `No such image: takosumi-runner:${TRANSPORT_TAG}`,
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Id: identity.imageId,
              Descriptor: {
                digest: identity.descriptorDigest,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
              },
              Os: "linux",
              Architecture: "amd64",
            }),
            stderr: "",
          };
        },
      },
    );

    if (identity === null) {
      await expect(reconciliation).rejects.toThrow(
        "docker image inspect takosumi-runner",
      );
    } else {
      await expect(reconciliation).rejects.toThrow(
        "runner_image_legacy_local_identity_mismatch",
      );
    }
    expect(remoteReadbacks).toBe(0);
    expect(readFileSync(input.state, "utf8").trim().split("\n")).toHaveLength(1);
    expect(existsSync(coordination.locator)).toBeFalse();
    expect(existsSync(coordination.lock)).toBeFalse();
  }
});

test("a proof-bearing lost acknowledgement preserves its image proof through reconciliation", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindDescriptorAwareAttemptThroughBuild(input, journalRoot);
  const descriptorDigest = `sha256:${"d".repeat(64)}`;
  const imageConfigDigest = `sha256:${"3".repeat(64)}`;
  const immutableRef =
    `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@${descriptorDigest}`;
  const [attempt] = readFileSync(input.state, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
  expect(attempt).toMatchObject({
    status: "publication-started",
    runtimeInputPlanProof: {
      kind: "takosumi.runner-image-runtime-input-plan-proof@v1",
      image: immutableRef,
    },
  });
  const reconciled = await runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      materializeSource: materializeFixtureSource,
      publicationJournalRoot: journalRoot,
      command: async (_executable, args) => {
        expect(args).toEqual(["manifest", "inspect", "--verbose", TRANSPORT_REF]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Descriptor: {
              mediaType: "application/vnd.oci.image.manifest.v1+json",
              digest: descriptorDigest,
              platform: { architecture: "amd64", os: "linux" },
            },
            OCIManifest: {
              schemaVersion: 2,
              mediaType: "application/vnd.oci.image.manifest.v1+json",
              config: { digest: imageConfigDigest },
            },
          }),
          stderr: "",
        };
      },
    },
  );
  expect(reconciled).toMatchObject({
    status: "published",
    image: { immutableRef, imageConfigDigest },
    runtimeInputPlanProof: {
      kind: "takosumi.runner-image-runtime-input-plan-proof@v1",
      image: immutableRef,
    },
  });
  const reconciliationRecords = readFileSync(input.state, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(reconciliationRecords[1]).toMatchObject({
    status: "published",
    build: {
      runtimeInputPlanProof: {
        kind: "takosumi.runner-image-runtime-input-plan-proof@v1",
        image: immutableRef,
      },
    },
  });

  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        materializeSource: materializeFixtureSource,
        publicationJournalRoot: journalRoot,
        command: async () => {
          throw new Error("resolved reconciliation must not inspect again");
        },
      },
    ),
  ).resolves.toMatchObject({
    status: "published",
    image: { immutableRef, imageConfigDigest },
  });

  const otherRepository = "https://github.com/example/takosumi.git";
  writeFileSync(input.sourcePin, JSON.stringify({
    kind: "takosumi.platform-release-source@v1",
    repository: otherRepository,
    commit: COMMIT,
  }));
  const originalGit = gitFor("fix/TASK-0032-runner-image");
  const replayEvidence = join(input.operator, "other-repository-replay.jsonl");
  await expect(runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile", evidence: replayEvidence },
    {
      repositoryRoot: input.repository,
      git: async (root, args) => args.join(" ") === "remote get-url origin"
        ? otherRepository
        : originalGit(root, args),
      materializeSource: materializeFixtureSource,
      publicationJournalRoot: journalRoot,
      command: async () => {
        throw new Error("resolved reconciliation must not inspect again");
      },
    },
  )).rejects.toThrow("runner_image_publication_reconciliation_identity_mismatch");
  expect(readFileSync(replayEvidence, "utf8")).not.toContain('"status":"published"');
});

test("proof-bearing reconciliation refuses descriptor drift without published evidence", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindDescriptorAwareAttemptThroughBuild(input, journalRoot);
  const reconciliationEvidence = join(
    input.operator,
    "descriptor-drift-reconciliation.jsonl",
  );
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input),
        command: "reconcile",
        evidence: reconciliationEvidence,
      },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        materializeSource: materializeFixtureSource,
        publicationJournalRoot: journalRoot,
        command: async (_executable, args) => {
          expect(args).toEqual([
            "manifest",
            "inspect",
            "--verbose",
            TRANSPORT_REF,
          ]);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Descriptor: {
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                digest: `sha256:${"e".repeat(64)}`,
                platform: { architecture: "amd64", os: "linux" },
              },
              OCIManifest: {
                schemaVersion: 2,
                mediaType: "application/vnd.oci.image.manifest.v1+json",
                config: { digest: `sha256:${"3".repeat(64)}` },
              },
            }),
            stderr: "",
          };
        },
      },
    ),
  ).rejects.toThrow("runner_image_remote_content_mismatch");
  expect(JSON.parse(readFileSync(reconciliationEvidence, "utf8"))).toMatchObject({
    operation: "reconcile",
    status: "incomplete",
    mutationOutcome: "read-only",
    diagnostic: { message: "runner_image_remote_content_mismatch" },
  });
  expect(readFileSync(reconciliationEvidence, "utf8")).not.toContain(
    '"status":"published"',
  );
  expect(readFileSync(input.state, "utf8").trim().split("\n")).toHaveLength(1);
});

test("a persisted resolution must bind the attempt to the descriptor rather than only the config", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindDescriptorAwareAttemptThroughBuild(input, journalRoot);
  const localDescriptorDigest = `sha256:${"d".repeat(64)}`;
  await runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      materializeSource: materializeFixtureSource,
      publicationJournalRoot: journalRoot,
      command: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          Descriptor: {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: localDescriptorDigest,
            platform: { architecture: "amd64", os: "linux" },
          },
          OCIManifest: {
            schemaVersion: 2,
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            config: { digest: localDescriptorDigest },
          },
        }),
        stderr: "",
      }),
    },
  );
  const [attempt, resolution] = readFileSync(input.state, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)) as [
    unknown,
    { immutableRef: string; build: { image: { immutableRef: string } } },
  ];
  const mismatchedImmutableRef =
    `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${"e".repeat(64)}`;
  resolution.immutableRef = mismatchedImmutableRef;
  resolution.build.image.immutableRef = mismatchedImmutableRef;
  writePrivate(
    input.state,
    `${JSON.stringify(attempt)}\n${JSON.stringify(resolution)}\n`,
  );

  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        materializeSource: materializeFixtureSource,
        publicationJournalRoot: journalRoot,
        command: async () => {
          throw new Error("invalid persisted resolution must not inspect again");
        },
      },
    ),
  ).rejects.toThrow("runner_image_publication_state_invalid");
});

test("explicit recovery seals a valid replaced closed prefix in v4 without changing v3", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const prefix = legacyPublicationPrefix(input, 6);
  const recovered = await replaceAndRecoverPublicationJournal(
    input,
    journalRoot,
    prefix,
  );
  expect(recovered.result).toMatchObject({
    operation: "recover-journal",
    status: "recovered",
    continuity: "unknown",
    observedPrefix: {
      byteLength: Buffer.byteLength(prefix),
      sha256: sha256(prefix),
    },
  });
  expect(readFileSync(recovered.coordination.locator)).toEqual(
    recovered.predecessorBytes,
  );
  expect(statSync(recovered.coordination.locator).ino).toBe(
    recovered.predecessorInode,
  );
  const v4 = JSON.parse(
    readFileSync(recovered.coordination.recoveryLocator, "utf8"),
  ) as {
    predecessor: { expectedJournalIdentity: { ino: string } };
    journalIdentity: { ino: string };
  };
  expect(v4).toMatchObject({
    kind: "takosumi.runner-image-publication-locator@v4",
    continuity: "unknown",
    journalPath: input.state,
    predecessor: { locatorSha256: sha256(recovered.predecessorBytes) },
    recoveredBy: {
      repository: REPOSITORY,
      commit: COMMIT,
      review: "operator:recovery-reviewer",
    },
  });
  expect(v4.predecessor.expectedJournalIdentity.ino).not.toBe(
    v4.journalIdentity.ino,
  );
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
    }),
  ).resolves.toMatchObject({ status: "planned" });
});

test("recovery refuses torn or malformed observed history before publishing v4", async () => {
  for (const source of [
    '{"kind":"takosumi.runner-image-publication-state@v2"',
    `${JSON.stringify(publicationAttempt(fixture()))}\nnot-json\n`,
  ]) {
    const input = fixture();
    const journalRoot = join(input.operator, "publication-locator");
    await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
    renameSync(input.state, join(input.operator, "displaced.jsonl"));
    writePrivate(input.state, source);
    await expect(
      runRunnerImageRelease(recoverJournalOptions(input), {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        publicationJournalRoot: journalRoot,
      }),
    ).rejects.toThrow("runner_image_publication_state_invalid");
    expect(
      existsSync(publicationCoordinationPaths(journalRoot).recoveryLocator),
    ).toBeFalse();
  }
});

test("a recovered known unresolved attempt still blocks build and reconciles only its exact ref", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const attempt = publicationAttempt(input, {
    localDescriptorDigest: `sha256:${"d".repeat(64)}`,
  });
  await replaceAndRecoverPublicationJournal(
    input,
    journalRoot,
    `${JSON.stringify(attempt)}\n`,
  );
  let nonceCalls = 0;
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
      accountId: "b".repeat(32),
      nonce: () => {
        nonceCalls += 1;
        return "02".repeat(16);
      },
    }),
  ).rejects.toThrow("runner_image_publication_reconciliation_required");
  expect(nonceCalls).toBe(0);
  const reconciled = await runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
      materializeSource: materializeFixtureSource,
      command: successfulPublicationCommand,
    },
  );
  expect(reconciled).toMatchObject({
    status: "published",
    image: { transportRef: attempt.image.transportRef, immutableRef: NEXT },
  });
});

test("recovery is idempotent and never rewrites an existing recovered prefix", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const recovered = await replaceAndRecoverPublicationJournal(
    input,
    journalRoot,
    legacyPublicationPrefix(input, 6),
  );
  const before = readFileSync(recovered.coordination.recoveryLocator);
  const inode = statSync(recovered.coordination.recoveryLocator).ino;
  await expect(
    runRunnerImageRelease(recoverJournalOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
    }),
  ).resolves.toMatchObject({ status: "already-recovered" });
  expect(readFileSync(recovered.coordination.recoveryLocator)).toEqual(before);
  expect(statSync(recovered.coordination.recoveryLocator).ino).toBe(inode);
});

test("ordinary v4 open refuses prefix tamper, missing state or v4, and a replaced journal", async () => {
  for (const mutation of ["tamper", "missing", "missing-v4", "replace"] as const) {
    const input = fixture();
    const journalRoot = join(input.operator, `publication-locator-${mutation}`);
    const prefix = legacyPublicationPrefix(input, 6);
    await replaceAndRecoverPublicationJournal(input, journalRoot, prefix);
    if (mutation === "tamper") {
      const bytes = readFileSync(input.state);
      bytes[0] = bytes[0] === 0x7b ? 0x5b : 0x7b;
      writeFileSync(input.state, bytes);
    } else if (mutation === "missing") {
      rmSync(input.state);
    } else if (mutation === "missing-v4") {
      rmSync(publicationCoordinationPaths(journalRoot).recoveryLocator);
    } else {
      renameSync(input.state, join(input.operator, "replaced-old.jsonl"));
      writePrivate(input.state, prefix);
    }
    await expect(
      runRunnerImageRelease(buildOptions(input), {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        publicationJournalRoot: journalRoot,
      }),
    ).rejects.toThrow();
    if (mutation === "missing-v4") {
      let nonceCalls = 0;
      let providerCalls = 0;
      await expect(
        runRunnerImageRelease(buildOptions(input, "staging", true), {
          repositoryRoot: input.repository,
          git: gitFor("fix/TASK-0032-runner-image"),
          publicationJournalRoot: journalRoot,
          accountId: "b".repeat(32),
          nonce: () => {
            nonceCalls += 1;
            return "07".repeat(16);
          },
          command: async () => {
            providerCalls += 1;
            throw new Error("provider must not be called");
          },
        }),
      ).rejects.toThrow("runner_image_publication_journal_identity_changed");
      expect(
        existsSync(publicationCoordinationPaths(journalRoot).recoveryLocator),
      ).toBeFalse();
      expect(nonceCalls).toBe(0);
      expect(providerCalls).toBe(0);
    }
  }
});

test("explicit recovery completes a durable v4 two-link crash window", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const recovered = await replaceAndRecoverPublicationJournal(
    input,
    journalRoot,
    legacyPublicationPrefix(input, 6),
  );
  const locator = JSON.parse(
    readFileSync(recovered.coordination.recoveryLocator, "utf8"),
  ) as { pendingName: string };
  const pending = join(journalRoot, locator.pendingName);
  linkSync(recovered.coordination.recoveryLocator, pending);
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
    }),
  ).rejects.toThrow();
  await expect(
    runRunnerImageRelease(recoverJournalOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
    }),
  ).resolves.toMatchObject({ status: "already-recovered" });
  expect(existsSync(pending)).toBeFalse();
  expect(statSync(recovered.coordination.recoveryLocator).nlink).toBe(1);
});

test("retained v4 with missing v3 cannot recreate v3 or touch journal/provider state", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const recovered = await replaceAndRecoverPublicationJournal(
    input,
    journalRoot,
    legacyPublicationPrefix(input, 6),
  );
  rmSync(recovered.coordination.locator);
  const stateBytes = readFileSync(input.state);
  const stateInode = statSync(input.state).ino;
  const v4Bytes = readFileSync(recovered.coordination.recoveryLocator);
  let providerCalls = 0;
  let nonceCalls = 0;
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
      accountId: "b".repeat(32),
      nonce: () => {
        nonceCalls += 1;
        return "08".repeat(16);
      },
      command: async () => {
        providerCalls += 1;
        throw new Error("provider must not be called");
      },
    }),
  ).rejects.toThrow("runner_image_publication_locator_invalid");
  expect(existsSync(recovered.coordination.locator)).toBeFalse();
  expect(readFileSync(input.state)).toEqual(stateBytes);
  expect(statSync(input.state).ino).toBe(stateInode);
  expect(readFileSync(recovered.coordination.recoveryLocator)).toEqual(v4Bytes);
  expect(providerCalls).toBe(0);
  expect(nonceCalls).toBe(0);
});

test("recovery rejects an alternate path before creating v4 metadata", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
  const alternate = join(input.operator, "alternate.jsonl");
  writePrivate(alternate, legacyPublicationPrefix(input, 6));
  await expect(
    runRunnerImageRelease(
      { ...recoverJournalOptions(input), state: alternate },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).rejects.toThrow("runner_image_publication_state_path_mismatch");
  expect(
    existsSync(publicationCoordinationPaths(journalRoot).recoveryLocator),
  ).toBeFalse();
});

test("v3 build and v4 recovery share the exact same scope lock", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
  renameSync(input.state, join(input.operator, "displaced.jsonl"));
  writePrivate(input.state, legacyPublicationPrefix(input, 6));
  let linked!: () => void;
  const lockLinked = new Promise<void>((resolve) => (linked = resolve));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const recovery = runRunnerImageRelease(recoverJournalOptions(input), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    publicationJournalRoot: journalRoot,
    publicationLockHook: async (phase) => {
      if (phase === "linked") {
        linked();
        await hold;
      }
    },
  });
  await lockLinked;
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
      accountId: "b".repeat(32),
    }),
  ).rejects.toThrow("runner_image_publication_locked");
  release();
  await expect(recovery).resolves.toMatchObject({ status: "recovered" });
});

test("recovery fsync failure publishes no v4 locator and performs no provider call", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindEmptyPublicationJournalThroughFailedBuild(input, journalRoot);
  renameSync(input.state, join(input.operator, "displaced.jsonl"));
  writePrivate(input.state, legacyPublicationPrefix(input, 6));
  let providerCalls = 0;
  await expect(
    runRunnerImageRelease(recoverJournalOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      publicationJournalRoot: journalRoot,
      command: async () => {
        providerCalls += 1;
        throw new Error("provider must not be called");
      },
      publicationRecoveryFsync: async () => {
        throw new Error("simulated fsync failure");
      },
    }),
  ).rejects.toThrow("simulated fsync failure");
  expect(providerCalls).toBe(0);
  const coordination = publicationCoordinationPaths(journalRoot);
  expect(existsSync(coordination.recoveryLocator)).toBeFalse();
  expect(readdirSync(journalRoot).some((name) =>
    name.startsWith(`${basename(coordination.recoveryLocator)}.pending-`)
  )).toBeFalse();
});

test("a fresh transport ref after unknown-continuity recovery may retain the same descriptor", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const historical = legacyPublicationAttempt(input, {
    release: "historical-same-digest",
    transportTag: "historical-same-digest",
    localDescriptorDigest: `sha256:${"d".repeat(64)}`,
  });
  await replaceAndRecoverPublicationJournal(
    input,
    journalRoot,
    `${JSON.stringify(historical)}\n${JSON.stringify(
      legacyPublicationResolution(historical, { immutableRef: NEXT }),
    )}\n`,
  );
  const record = await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
    nonce: () => "05".repeat(16),
  });
  expect(record).toMatchObject({
    status: "published",
    image: { immutableRef: NEXT },
  });
  expect((record as { image: { transportRef: string } }).image.transportRef).not.toBe(
    historical.image.transportRef,
  );
});

test("a release-scope journal locator rejects an alternate caller-selected state path", async () => {
  const input = fixture();
  writePrivate(input.state, `${JSON.stringify(publicationAttempt(input))}\n`);
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        materializeSource: materializeFixtureSource,
        command: withLegacyLocalImageProof(async () => ({
          exitCode: 2,
          stdout: "",
          stderr: "network timeout while reading manifest",
        })),
      },
    ),
  ).rejects.toThrow("docker manifest inspect --verbose failed with exit 2");

  const alternateState = join(input.operator, "alternate-publication-state.jsonl");
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input, "staging", true), state: alternateState },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        accountId: "b".repeat(32),
        nonce: () => "03".repeat(16),
      },
    ),
  ).rejects.toThrow("runner_image_publication_state_path_mismatch");
});

test("the release-scope journal lock serializes unresolved-check and publication attempt", async () => {
  const input = fixture();
  let enteredMaterialization!: () => void;
  const materializationEntered = new Promise<void>((resolve) => {
    enteredMaterialization = resolve;
  });
  let releaseMaterialization!: () => void;
  const holdMaterialization = new Promise<void>((resolve) => {
    releaseMaterialization = resolve;
  });
  const first = runRunnerImageRelease(buildOptions(input, "staging", true), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    nonce: () => "02".repeat(16),
    accountId: "b".repeat(32),
    materializeSource: async () => {
      enteredMaterialization();
      await holdMaterialization;
      throw new Error("stop-first-build");
    },
  });
  await materializationEntered;
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "concurrent-evidence.jsonl"),
      },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        accountId: "b".repeat(32),
        nonce: () => "03".repeat(16),
      },
    ),
  ).rejects.toThrow("runner_image_publication_locked");
  releaseMaterialization();
  await expect(first).rejects.toThrow("stop-first-build");
});

test("publication target account must equal the realized previous-image account before locking or pushing", async () => {
  const input = fixture();
  let childCalls = 0;
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      accountId: "c".repeat(32),
      nonce: () => "02".repeat(16),
      command: async () => {
        childCalls += 1;
        throw new Error("must not invoke a child command");
      },
    }),
  ).rejects.toThrow("runner_image_publication_account_mismatch");
  expect(childCalls).toBe(0);
});

test("a mismatched prior-image account cannot fork the lock and race the same publication target", async () => {
  const firstInput = fixture();
  const mismatchedInput = fixture(
    `registry.cloudflare.com/${"c".repeat(32)}/takosumi-runner@sha256:${"d".repeat(64)}`,
  );
  const journalRoot = join(firstInput.operator, "publication-locator");
  let enteredMaterialization!: () => void;
  const materializationEntered = new Promise<void>((resolve) => {
    enteredMaterialization = resolve;
  });
  let releaseMaterialization!: () => void;
  const holdMaterialization = new Promise<void>((resolve) => {
    releaseMaterialization = resolve;
  });
  const first = runRunnerImageRelease(
    buildOptions(firstInput, "staging", true),
    {
      repositoryRoot: firstInput.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      accountId: "b".repeat(32),
      nonce: () => "02".repeat(16),
      publicationJournalRoot: journalRoot,
      materializeSource: async () => {
        enteredMaterialization();
        await holdMaterialization;
        throw new Error("stop-first-build");
      },
    },
  );
  await materializationEntered;

  let secondMutationCalls = 0;
  await expect(
    runRunnerImageRelease(
      buildOptions(mismatchedInput, "staging", true),
      {
        repositoryRoot: mismatchedInput.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        accountId: "b".repeat(32),
        nonce: () => {
          secondMutationCalls += 1;
          return "03".repeat(16);
        },
        publicationJournalRoot: journalRoot,
        materializeSource: async () => {
          secondMutationCalls += 1;
        },
        command: async () => {
          secondMutationCalls += 1;
          throw new Error("must not invoke a child command");
        },
      },
    ),
  ).rejects.toThrow("runner_image_publication_account_mismatch");
  expect(secondMutationCalls).toBe(0);

  releaseMaterialization();
  await expect(first).rejects.toThrow("stop-first-build");
});

test("a valid dead-process journal lock is reclaimed without weakening active-lock exclusion", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  const locatorName = readdirSync(journalRoot).find((name) =>
    name.endsWith(".locator.json"),
  );
  expect(locatorName).toBeDefined();
  const locator = JSON.parse(
    readFileSync(join(journalRoot, locatorName!), "utf8"),
  ) as {
    scope: string;
    hostIdentity: {
      machineIdSha256: string;
      pidNamespaceDev: string;
      pidNamespaceIno: string;
    };
  };
  const lockPath = join(
    journalRoot,
    locatorName!.replace(/\.locator\.json$/u, ".lock"),
  );
  writePrivate(lockPath, "");
  const lockStatus = statSync(lockPath, { bigint: true });
  const pendingName = `${basename(lockPath)}.pending-2147483647-${"a".repeat(32)}`;
  writePrivate(
    lockPath,
    `${JSON.stringify({
      kind: "takosumi.runner-image-publication-lock@v3",
      scope: locator.scope,
      lockPath,
      pendingName,
      fileIdentity: {
        dev: lockStatus.dev.toString(),
        ino: lockStatus.ino.toString(),
        birthtimeNs: lockStatus.birthtimeNs.toString(),
      },
      hostIdentity: locator.hostIdentity,
      pid: 2_147_483_647,
      bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      processStartTicks: "1",
      acquiredAt: "2026-08-27T00:00:00.000Z",
    })}\n`,
  );
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "second-build.jsonl"),
      },
      {
        ...buildRuntime(input, successfulPublicationCommand),
        nonce: () => "02".repeat(16),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).resolves.toMatchObject({ status: "published" });
});

test("a same-machine journal locator survives a changed PID namespace after restart", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  const locatorName = readdirSync(journalRoot).find((name) =>
    name.endsWith(".locator.json"),
  );
  expect(locatorName).toBeDefined();
  const locatorPath = join(journalRoot, locatorName!);
  const locator = JSON.parse(readFileSync(locatorPath, "utf8")) as {
    hostIdentity: {
      machineIdSha256: string;
      pidNamespaceDev: string;
      pidNamespaceIno: string;
    };
  };
  writePrivate(
    locatorPath,
    `${JSON.stringify({
      ...locator,
      hostIdentity: {
        ...locator.hostIdentity,
        pidNamespaceDev: (BigInt(locator.hostIdentity.pidNamespaceDev) + 1n).toString(),
        pidNamespaceIno: (BigInt(locator.hostIdentity.pidNamespaceIno) + 1n).toString(),
      },
    })}\n`,
  );
  const locatorBytes = readFileSync(locatorPath);

  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "same-machine-pid-namespace.jsonl"),
      },
      {
        ...buildRuntime(input, successfulPublicationCommand),
        nonce: () => "02".repeat(16),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).resolves.toMatchObject({ status: "published" });
  expect(readFileSync(locatorPath)).toEqual(locatorBytes);
});

test("a same-machine PID namespace change does not bypass an unresolved attempt", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await bindDescriptorAwareAttemptThroughBuild(input, journalRoot);
  const locatorName = readdirSync(journalRoot).find((name) =>
    name.endsWith(".locator.json"),
  );
  expect(locatorName).toBeDefined();
  const locatorPath = join(journalRoot, locatorName!);
  const locator = JSON.parse(readFileSync(locatorPath, "utf8")) as {
    hostIdentity: {
      machineIdSha256: string;
      pidNamespaceDev: string;
      pidNamespaceIno: string;
    };
  };
  writePrivate(
    locatorPath,
    `${JSON.stringify({
      ...locator,
      hostIdentity: {
        ...locator.hostIdentity,
        pidNamespaceDev: (BigInt(locator.hostIdentity.pidNamespaceDev) + 1n).toString(),
        pidNamespaceIno: (BigInt(locator.hostIdentity.pidNamespaceIno) + 1n).toString(),
      },
    })}\n`,
  );
  let nonceCalls = 0;

  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "same-machine-unresolved.jsonl"),
      },
      {
        ...buildRuntime(input, async () => {
          throw new Error("an unresolved attempt must stop before Docker");
        }),
        nonce: () => {
          nonceCalls += 1;
          return "02".repeat(16);
        },
        publicationJournalRoot: journalRoot,
      },
    ),
  ).rejects.toThrow("runner_image_publication_reconciliation_required");
  expect(nonceCalls).toBe(0);
});

test("a foreign PID namespace lock is retained even when its process is dead", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  const locatorName = readdirSync(journalRoot).find((name) =>
    name.endsWith(".locator.json"),
  )!;
  const locator = JSON.parse(
    readFileSync(join(journalRoot, locatorName), "utf8"),
  ) as {
    scope: string;
    hostIdentity: {
      machineIdSha256: string;
      pidNamespaceDev: string;
      pidNamespaceIno: string;
    };
  };
  const lockPath = join(
    journalRoot,
    locatorName.replace(/\.locator\.json$/u, ".lock"),
  );
  writePrivate(lockPath, "");
  const lockStatus = statSync(lockPath, { bigint: true });
  const lockBytes = `${JSON.stringify({
    kind: "takosumi.runner-image-publication-lock@v3",
    scope: locator.scope,
    lockPath,
    pendingName: `${basename(lockPath)}.pending-2147483647-${"a".repeat(32)}`,
    fileIdentity: {
      dev: lockStatus.dev.toString(),
      ino: lockStatus.ino.toString(),
      birthtimeNs: lockStatus.birthtimeNs.toString(),
    },
    hostIdentity: {
      ...locator.hostIdentity,
      pidNamespaceDev: (BigInt(locator.hostIdentity.pidNamespaceDev) + 1n).toString(),
      pidNamespaceIno: (BigInt(locator.hostIdentity.pidNamespaceIno) + 1n).toString(),
    },
    pid: 2_147_483_647,
    bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    processStartTicks: "1",
    acquiredAt: "2026-08-27T00:00:00.000Z",
  })}\n`;
  writePrivate(lockPath, lockBytes);

  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "foreign-pid-namespace.jsonl"),
      },
      {
        ...buildRuntime(input, successfulPublicationCommand),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).rejects.toThrow("runner_image_publication_lock_foreign_host");
  expect(readFileSync(lockPath, "utf8")).toBe(lockBytes);
});

test("lock publication is atomic when the owner crashes before the canonical link", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      ...buildRuntime(input, successfulPublicationCommand),
      publicationJournalRoot: journalRoot,
      publicationLockHook: async (phase) => {
        if (phase === "prepared") throw new Error("simulated-lock-owner-crash");
      },
    }),
  ).rejects.toThrow("simulated-lock-owner-crash");
  expect(
    existsSync(journalRoot) &&
      readdirSync(journalRoot).some((name) => name.endsWith(".lock")),
  ).toBe(false);

  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "retry-after-lock-crash.jsonl"),
      },
      {
        ...buildRuntime(input, successfulPublicationCommand),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).resolves.toMatchObject({ status: "published" });
});

test("a foreign-boot lock is never reclaimed as a dead local process", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  const locatorName = readdirSync(journalRoot).find((name) =>
    name.endsWith(".locator.json"),
  )!;
  const locator = JSON.parse(
    readFileSync(join(journalRoot, locatorName), "utf8"),
  ) as {
    scope: string;
    hostIdentity: {
      machineIdSha256: string;
      pidNamespaceDev: string;
      pidNamespaceIno: string;
    };
  };
  const lockPath = join(
    journalRoot,
    locatorName.replace(/\.locator\.json$/u, ".lock"),
  );
  writePrivate(lockPath, "");
  const status = statSync(lockPath, { bigint: true });
  writePrivate(
    lockPath,
    `${JSON.stringify({
      kind: "takosumi.runner-image-publication-lock@v3",
      scope: locator.scope,
      lockPath,
      pendingName: `${basename(lockPath)}.pending-${process.pid}-${"a".repeat(32)}`,
      fileIdentity: {
        dev: status.dev.toString(),
        ino: status.ino.toString(),
        birthtimeNs: status.birthtimeNs.toString(),
      },
      hostIdentity: locator.hostIdentity,
      pid: process.pid,
      bootId: "00000000-0000-4000-8000-000000000001",
      processStartTicks: "1",
      acquiredAt: "2026-08-27T00:00:00.000Z",
    })}\n`,
  );

  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "foreign-boot.jsonl"),
      },
      {
        ...buildRuntime(input, successfulPublicationCommand),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).rejects.toThrow("runner_image_publication_lock_foreign_boot");
  expect(existsSync(lockPath)).toBe(true);
});

test("the fixed journal locator enforces one physical machine", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  const locatorName = readdirSync(journalRoot).find((name) =>
    name.endsWith(".locator.json"),
  )!;
  const locatorPath = join(journalRoot, locatorName);
  const locator = JSON.parse(readFileSync(locatorPath, "utf8")) as {
    hostIdentity: { machineIdSha256: string };
  };
  writePrivate(
    locatorPath,
    `${JSON.stringify({
      ...locator,
      hostIdentity: {
        ...locator.hostIdentity,
        machineIdSha256: `sha256:${"f".repeat(64)}`,
      },
    })}\n`,
  );
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "foreign-host.jsonl"),
      },
      {
        ...buildRuntime(input, successfulPublicationCommand),
        publicationJournalRoot: journalRoot,
      },
    ),
  ).rejects.toThrow("runner_image_publication_host_mismatch");
});

test("journal rotation after binding cannot bypass the descriptor-bound unresolved state", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  writePrivate(input.state, `${JSON.stringify(publicationAttempt(input))}\n`);
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        materializeSource: materializeFixtureSource,
        publicationJournalRoot: journalRoot,
        command: withLegacyLocalImageProof(async () => ({
          exitCode: 2,
          stdout: "",
          stderr: "network timeout while reading manifest",
        })),
      },
    ),
  ).rejects.toThrow("docker manifest inspect --verbose failed with exit 2");

  let nonceCalls = 0;
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "rotated-journal.jsonl"),
      },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        accountId: "b".repeat(32),
        nonce: () => {
          nonceCalls += 1;
          return "02".repeat(16);
        },
        publicationJournalRoot: journalRoot,
        publicationJournalHook: async (phase) => {
          if (phase !== "opened") return;
          renameSync(input.state, `${input.state}.rotated`);
          writePrivate(input.state, "");
        },
      },
    ),
  ).rejects.toThrow("runner_image_publication_journal_identity_changed");
  expect(nonceCalls).toBe(0);
});

test("a missing bound publication journal is never recreated as empty", async () => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, successfulPublicationCommand),
    publicationJournalRoot: journalRoot,
  });
  rmSync(input.state);
  let nonceCalls = 0;
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input, "staging", true),
        evidence: join(input.operator, "missing-journal.jsonl"),
      },
      {
        ...buildRuntime(input, successfulPublicationCommand),
        nonce: () => {
          nonceCalls += 1;
          return "02".repeat(16);
        },
        publicationJournalRoot: journalRoot,
      },
    ),
  ).rejects.toThrow("runner_image_publication_journal_missing");
  expect(nonceCalls).toBe(0);
});

test("a mismatched journal resolution cannot clear an unknown publication", async () => {
  const input = fixture();
  writePrivate(
    input.state,
    [
      JSON.stringify(publicationAttempt(input)),
      JSON.stringify({
        kind: "takosumi.runner-image-publication-state@v2",
        status: "reconciled-absent",
        environment: "staging",
        release: "different-release",
        observedAt: "2026-08-27T00:01:00.000Z",
        transportRef: TRANSPORT_REF,
        diagnostic: {
          code: "ReleaseCommandError",
          message: "manifest absent",
          command: "docker manifest inspect --verbose",
          exitCode: 1,
          stdout: "",
          stderr: `no such manifest: ${TRANSPORT_REF}`,
        },
      }),
      "",
    ].join("\n"),
  );
  let nonceCalls = 0;
  await expect(
    runRunnerImageRelease(buildOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      nonce: () => {
        nonceCalls += 1;
        return "02".repeat(16);
      },
    }),
  ).rejects.toThrow("runner_image_publication_state_invalid");
  expect(nonceCalls).toBe(0);
});

test("read-only reconciliation can prove an exact recorded transport tag absent", async () => {
  const input = fixture();
  writePrivate(input.state, `${JSON.stringify(publicationAttempt(input))}\n`);
  const reconciled = await runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      materializeSource: materializeFixtureSource,
      command: withLegacyLocalImageProof(async () => ({
        exitCode: 1,
        stdout: "",
        stderr: `no such manifest: ${TRANSPORT_REF}`,
      })),
    },
  );
  expect(reconciled).toMatchObject({
    operation: "reconcile",
    status: "absent",
    transportRef: TRANSPORT_REF,
  });
  await expect(
    runRunnerImageRelease(
      {
        ...buildOptions(input),
        evidence: join(input.operator, "alternate-build.jsonl"),
      },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        nonce: () => "02".repeat(16),
      },
    ),
  ).resolves.toMatchObject({ status: "planned" });
});

test("fresh pull authentication failure leaves the exact publication attempt unresolved", async () => {
  const input = fixture();
  writePrivate(input.state, `${JSON.stringify(publicationAttempt(input))}\n`);
  const calls: string[][] = [];
  await expect(
    runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        materializeSource: materializeFixtureSource,
        registryPullAuth: async () => {
          throw new Error("runner_image_pull_auth_credentials_failed");
        },
        command: withLegacyLocalImageProof(async (executable, args) => {
          calls.push([executable, ...args]);
          throw new Error("manifest must not run without fresh pull auth");
        }),
      },
    ),
  ).rejects.toThrow("runner_image_pull_auth_credentials_failed");
  expect(calls).toEqual([]);
  expect(readFileSync(input.state, "utf8").trim().split("\n")).toHaveLength(1);
  const evidence = readFileSync(input.evidence, "utf8");
  expect(evidence).toContain('"status":"incomplete"');
  expect(evidence).not.toContain("published");
});

test("reconcile refuses a different registry account before minting pull credentials", async () => {
  const input = fixture();
  writePrivate(input.state, `${JSON.stringify(publicationAttempt(input))}\n`);
  let minted = false;
  await expect(runRunnerImageRelease(
    { ...buildOptions(input), command: "reconcile" },
    {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      accountId: "c".repeat(32),
      materializeSource: materializeFixtureSource,
      registryPullAuth: async () => { minted = true; },
      command: withLegacyLocalImageProof(async () => {
        throw new Error("manifest must not run for a different account");
      }),
    },
  )).rejects.toThrow("runner_image_publication_account_mismatch");
  expect(minted).toBeFalse();
  expect(readFileSync(input.state, "utf8").trim().split("\n")).toHaveLength(1);
});

test("fresh pull credentials use an isolated Docker config and never enter diagnostics", async () => {
  const input = fixture();
  const bin = join(input.operator, "auth-bin");
  const config = join(input.operator, "docker-config");
  const trace = join(input.operator, "auth-trace.jsonl");
  const fail = join(input.operator, "auth-fail");
  const secret = "fixture-password-never-log";
  mkdirSync(bin, { mode: 0o700 });
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(join(bin, "bunx"), [
    `#!${process.execPath}`,
    'import { appendFileSync, existsSync } from "node:fs";',
    `const trace=${JSON.stringify(trace)},secret=${JSON.stringify(secret)},fail=${JSON.stringify(fail)};`,
    'appendFileSync(trace, JSON.stringify({kind:"issue",args:process.argv.slice(2),account:process.env.CLOUDFLARE_ACCOUNT_ID,logs:process.env.WRANGLER_WRITE_LOGS,metrics:process.env.WRANGLER_SEND_METRICS,tokenPresent:Boolean(process.env.CLOUDFLARE_API_TOKEN)})+"\\n");',
    'if(existsSync(fail)){process.stdout.write(secret);process.stderr.write(secret);process.exit(1);}',
    'process.stdout.write(JSON.stringify({username:"v1",password:secret}));',
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(bin, "docker"), [
    `#!${process.execPath}`,
    'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `const trace=${JSON.stringify(trace)},secret=${JSON.stringify(secret)};`,
    'const args=process.argv.slice(2),password=readFileSync(0,"utf8");',
    'appendFileSync(trace, JSON.stringify({kind:"login",args,passwordMatches:password===secret,envDockerConfig:process.env.DOCKER_CONFIG??null})+"\\n");',
    'writeFileSync(join(args[1],"config.json"),"{}",{mode:0o644});',
  ].join("\n"), { mode: 0o755 });
  const previousPath = process.env.PATH;
  const previousToken = process.env.CLOUDFLARE_API_TOKEN;
  try {
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    delete process.env.CLOUDFLARE_API_TOKEN;
    await authorizeRunnerRegistryPull(
      "registry.cloudflare.com", config, input.repository, input.config, "b".repeat(32),
    );
    const records = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      kind: "issue",
      args: ["--no-install", "wrangler", "containers", "registries", "credentials", "registry.cloudflare.com", "--pull", "--json", "--config", input.config],
      account: "b".repeat(32),
      logs: "false",
      metrics: "false",
      tokenPresent: false,
    });
    expect(records[1]).toMatchObject({
      kind: "login",
      args: ["--config", config, "login", "--password-stdin", "--username", "v1", "registry.cloudflare.com"],
      passwordMatches: true,
      envDockerConfig: null,
    });
    expect(statSync(join(config, "config.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(trace, "utf8")).not.toContain(secret);

    writeFileSync(fail, "true");
    await expect(authorizeRunnerRegistryPull(
      "registry.cloudflare.com", config, input.repository, input.config, "b".repeat(32),
    )).rejects.toThrow("runner_image_pull_auth_credentials_failed");
    expect(readFileSync(trace, "utf8")).not.toContain(secret);

    writePrivate(input.state, `${JSON.stringify(publicationAttempt(input))}\n`);
    await expect(runRunnerImageRelease(
      { ...buildOptions(input), command: "reconcile" },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        materializeSource: materializeFixtureSource,
        registryPullAuth: authorizeRunnerRegistryPull,
        command: withLegacyLocalImageProof(async () => {
          throw new Error("manifest must not run after auth failure");
        }),
      },
    )).rejects.toThrow("runner_image_pull_auth_credentials_failed");
    const evidence = readFileSync(input.evidence, "utf8");
    expect(evidence).toContain('"status":"incomplete"');
    expect(evidence).not.toContain(secret);
    expect(readFileSync(input.state, "utf8").trim().split("\n")).toHaveLength(1);
    expect(readdirSync(input.operator).some((name) =>
      name.startsWith(".takosumi-runner-reconcile-")
    )).toBeFalse();
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = previousToken;
  }
});

test("candidate build authenticates and loads exact native bytes without rebuilding or rerunning them", async () => {
  const input = fixture();
  writeCandidateArtifacts(input);
  const observed: string[][] = [];
  const imageStore = candidateLocalImageStore();
  const record = await runRunnerImageRelease(candidateBuildOptions(input), {
    ...buildRuntime(
      input,
      async (executable, args) => {
        if (executable === "gh" && args[0] === "attestation") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                attestation: { bundle: "same-native-candidate-attestation" },
                verificationResult: { statement: { subject: [{}] } },
              },
            ]),
            stderr: "",
          };
        }
        return successfulPublicationCommand(executable, args);
      },
      observed,
      imageStore.command,
    ),
  });

  expect(record).toMatchObject({
    status: "published",
    source: { commit: COMMIT },
    image: { immutableRef: NEXT },
    runtimeInputPlanProof: {
      kind: "takosumi.runner-image-runtime-input-plan-proof@v1",
      image: NEXT,
    },
  });
  const gh = observed.filter((command) => command[0] === "gh");
  expect(gh).toHaveLength(2);
  for (const command of gh) {
    expect(command).toContain("--bundle");
    expect(command).toContain("--repo");
    expect(command).toContain("tako0614/takosumi");
    expect(command).toContain("--signer-workflow");
    expect(command).toContain(
      "tako0614/takosumi/.github/workflows/runner-image-proof.yml",
    );
    expect(command).toContain("--signer-digest");
    expect(command).toContain(COMMIT);
    expect(command).toContain("--source-digest");
    expect(command).toContain("--deny-self-hosted-runners");
    expect(command).toContain("--format");
    expect(command).toContain("json");
  }
  expect(
    observed.some(
      (command) => command[0] === "docker" && command[1] === "buildx",
    ),
  ).toBeFalse();
  expect(
    observed.some(
      (command) =>
        command[0] === "docker" &&
        (command[1] === "run" || command[1] === "exec"),
    ),
  ).toBeFalse();
  expect(
    observed.find(
      (command) =>
        command[0] === "docker" &&
        command[1] === "image" &&
        command[2] === "load",
    ),
  ).toContain("--platform");
  expect(
    observed.find(
      (command) =>
        command[0] === "docker" &&
        command[1] === "image" &&
        command[2] === "tag",
    ),
  ).toEqual([
    "docker",
    "image",
    "tag",
    `takosumi-runner-native-candidate:${COMMIT}`,
    `takosumi-runner:${TRANSPORT_TAG}`,
  ]);
  expect(imageStore.hasFixedTag()).toBeFalse();
  expect(imageStore.removals()).toBe(1);
});

test("candidate archive work receives a bounded long timeout without widening normal release command budgets", async () => {
  const timeoutSpy = spyOn(globalThis, "setTimeout");
  type ObservedTimeout = Readonly<{
    executable: string;
    args: readonly string[];
    milliseconds: number;
  }>;
  const instrument = (
    runtime: ReturnType<typeof buildRuntime>,
    observed: ObservedTimeout[],
  ) => ({
    ...runtime,
    command: async (
      executable: string,
      args: readonly string[],
      cwd: string,
    ) => {
      const milliseconds = timeoutSpy.mock.calls.at(-1)?.[1];
      if (typeof milliseconds !== "number") {
        throw new Error("release command did not install a bounded timeout");
      }
      observed.push({ executable, args: [...args], milliseconds });
      void cwd;
      return runtime.command(executable, args);
    },
  });

  try {
    const candidateInput = fixture();
    writeCandidateArtifacts(candidateInput);
    const candidateTimeouts: ObservedTimeout[] = [];
    const imageStore = candidateLocalImageStore();
    await runRunnerImageRelease(
      candidateBuildOptions(candidateInput),
      instrument(
        buildRuntime(
          candidateInput,
          successfulCandidatePublicationCommand,
          undefined,
          imageStore.command,
        ),
        candidateTimeouts,
      ),
    );

    expect(
      candidateTimeouts
        .filter(
          ({ executable, args }) =>
            executable === "gh" && args[0] === "attestation",
        )
        .map(({ args, milliseconds }) => [basename(args[2]!), milliseconds]),
    ).toEqual([
      ["candidate.json", 2 * 60_000],
      ["runner-image.tar", 30 * 60_000],
    ]);
    expect(
      candidateTimeouts
        .filter(
          ({ executable, args }) =>
            executable === "docker" &&
            args[0] === "image" &&
            args[1] === "load",
        )
        .map(({ milliseconds }) => milliseconds),
    ).toEqual([30 * 60_000]);
    expect(
      candidateTimeouts
        .filter(
          ({ executable, args }) =>
            executable === "docker" &&
            args[0] === "image" &&
            args[1] !== "load",
        )
        .every(({ milliseconds }) => milliseconds === 2 * 60_000),
    ).toBeTrue();

    const normalInput = fixture();
    const normalTimeouts: ObservedTimeout[] = [];
    await runRunnerImageRelease(
      buildOptions(normalInput, "staging", true),
      instrument(
        buildRuntime(normalInput, successfulPublicationCommand),
        normalTimeouts,
      ),
    );

    expect(
      normalTimeouts
        .filter(
          ({ executable, args }) =>
            executable === "docker" && args[0] === "buildx",
        )
        .map(({ milliseconds }) => milliseconds),
    ).toEqual([30 * 60_000]);
    expect(
      normalTimeouts
        .filter(
          ({ executable, args }) =>
            executable === "docker" &&
            (args[0] === "run" ||
              args[0] === "exec" ||
              (args[0] === "rm" && args[1] === "--force")),
        )
        .map(({ milliseconds }) => milliseconds),
    ).toEqual([30_000, 30_000, 30_000]);
    expect(
      normalTimeouts
        .filter(
          ({ executable, args }) =>
            executable === "bunx" &&
            args[0] === "wrangler" &&
            args[1] === "containers" &&
            args[2] === "push",
        )
        .map(({ milliseconds }) => milliseconds),
    ).toEqual([15 * 60_000]);
    expect(
      normalTimeouts
        .filter(
          ({ executable }) => executable === "curl" || executable === "cosign",
        )
        .every(({ milliseconds }) => milliseconds === 2 * 60_000),
    ).toBeTrue();
    expect(
      normalTimeouts
        .filter(
          ({ executable, args }) =>
            executable === "docker" &&
            (args[0] === "image" || args[0] === "manifest"),
        )
        .every(({ milliseconds }) => milliseconds === 2 * 60_000),
    ).toBeTrue();
  } finally {
    timeoutSpy.mockRestore();
  }
});

test("one authenticated candidate can be consumed by sequential releases on the same Docker host", async () => {
  const input = fixture();
  writeCandidateArtifacts(input);
  const observed: string[][] = [];
  const imageStore = candidateLocalImageStore();
  const runtime = buildRuntime(
    input,
    successfulCandidatePublicationCommand,
    observed,
    imageStore.command,
  );
  const first = await runRunnerImageRelease(candidateBuildOptions(input), {
    ...runtime,
    nonce: () => "01".repeat(16),
  });
  const second = await runRunnerImageRelease(
    { ...candidateBuildOptions(input), release: "release-2" },
    { ...runtime, nonce: () => "02".repeat(16) },
  );

  expect(first).toMatchObject({ status: "published", release: "release-1" });
  expect(second).toMatchObject({ status: "published", release: "release-2" });
  expect(imageStore.hasFixedTag()).toBeFalse();
  expect(imageStore.removals()).toBe(2);
  expect(
    observed.filter(
      (command) =>
        command[0] === "docker" &&
        command[1] === "image" &&
        command[2] === "load",
    ),
  ).toHaveLength(2);
});

test("post-load prepublication failure cleans the fixed tag and permits exact retry", async () => {
  const input = fixture();
  writeCandidateArtifacts(input);
  const observed: string[][] = [];
  const imageStore = candidateLocalImageStore();
  const runtime = buildRuntime(
    input,
    successfulCandidatePublicationCommand,
    observed,
    imageStore.command,
  );
  imageStore.failNextTransportInspection();
  await expect(
    runRunnerImageRelease(candidateBuildOptions(input), {
      ...runtime,
      nonce: () => "01".repeat(16),
    }),
  ).rejects.toThrow("failed before publication");
  expect(readFileSync(input.state, "utf8")).toBe("");
  expect(imageStore.hasFixedTag()).toBeFalse();
  expect(imageStore.removals()).toBe(1);

  await expect(
    runRunnerImageRelease(candidateBuildOptions(input), {
      ...runtime,
      nonce: () => "02".repeat(16),
    }),
  ).resolves.toMatchObject({ status: "published" });
  expect(imageStore.hasFixedTag()).toBeFalse();
  expect(imageStore.removals()).toBe(2);
});

test("candidate cleanup preserves an identity-swapped tag and refuses before publication", async () => {
  const input = fixture();
  writeCandidateArtifacts(input);
  const observed: string[][] = [];
  const imageStore = candidateLocalImageStore();
  imageStore.swapCandidateBeforeCleanup();
  await expect(
    runRunnerImageRelease(candidateBuildOptions(input), {
      ...buildRuntime(
        input,
        successfulCandidatePublicationCommand,
        observed,
        imageStore.command,
      ),
    }),
  ).rejects.toThrow("runner_image_native_candidate_local_tag_cleanup_failed");
  expect(readFileSync(input.state, "utf8")).toBe("");
  expect(imageStore.hasFixedTag()).toBeTrue();
  expect(imageStore.fixedTagIdentity()).toMatchObject({
    Id: `sha256:${"e".repeat(64)}`,
  });
  expect(imageStore.removals()).toBe(0);
  expect(
    observed.some(
      (command) =>
        command[0] === "bunx" ||
        (command[0] === "docker" && command[1] === "manifest"),
    ),
  ).toBeFalse();
});

test("candidate provenance failures stop before Docker load, publication journal append, or registry access", async () => {
  for (const failure of [
    "wrong repository",
    "wrong source SHA",
    "wrong signer workflow",
    "self-hosted runner",
    "malformed bundle",
  ]) {
    const input = fixture();
    writeCandidateArtifacts(input);
    const observed: string[][] = [];
    await expect(
      runRunnerImageRelease(candidateBuildOptions(input), {
        ...buildRuntime(
          input,
          async (executable, args) => {
            if (executable === "gh" && args[0] === "attestation") {
              return failure === "malformed bundle"
                ? { exitCode: 0, stdout: "not-json", stderr: "" }
                : { exitCode: 1, stdout: "", stderr: failure };
            }
            throw new Error(`unexpected command: ${executable} ${args.join(" ")}`);
          },
          observed,
        ),
      }),
    ).rejects.toThrow();
    expect(readFileSync(input.state, "utf8")).toBe("");
    expect(
      observed.some(
        (command) =>
          (command[0] === "docker" &&
            (command[1] === "manifest" || command[2] === "load")) ||
          (command[0] === "bunx" && command.includes("push")),
      ),
    ).toBeFalse();
  }
});

test("candidate source, archive, record, platform, and loaded descriptor mismatches never start publication", async () => {
  const cases = [
    {
      name: "repository",
      record: { repository: "https://github.com/example/forged.git" },
    },
    {
      name: "source authority",
      record: { repository: "https://github.com/TAKO0614/takosumi.git" },
    },
    { name: "source sha", record: { commit: "8".repeat(40) } },
    { name: "source tree", record: { treeSha256: `sha256:${"7".repeat(64)}` } },
    {
      name: "Dockerfile",
      record: { dockerfileSha256: `sha256:${"6".repeat(64)}` },
    },
    { name: "archive", record: { archiveSha256: `sha256:${"5".repeat(64)}` } },
    { name: "platform", record: { architecture: "arm64" } },
    {
      name: "media type",
      record: {
        descriptorMediaType: "application/vnd.oci.image.manifest.v1+json",
      },
    },
    {
      name: "descriptor",
      record: { descriptorDigest: `sha256:${"4".repeat(64)}` },
    },
  ] as const;
  for (const testCase of cases) {
    const input = fixture();
    writeCandidateArtifacts(input, testCase.record);
    const observed: string[][] = [];
    await expect(
      runRunnerImageRelease(candidateBuildOptions(input), {
        ...buildRuntime(
          input,
          async (executable, args) => {
            if (executable === "gh" && args[0] === "attestation") {
              return {
                exitCode: 0,
                stdout: JSON.stringify([
                  {
                    attestation: { bundle: "same-candidate-attestation" },
                    verificationResult: { statement: { subject: [{}] } },
                  },
                ]),
                stderr: "",
              };
            }
            if (
              executable === "docker" &&
              args[0] === "image" &&
              args[1] === "load"
            ) {
              return { exitCode: 0, stdout: "", stderr: "" };
            }
            throw new Error(`unexpected command: ${executable} ${args.join(" ")}`);
          },
          observed,
          (args) =>
            args[2]?.startsWith("takosumi-runner-native-candidate:") &&
            !observed.some(
              (command) =>
                command[0] === "docker" &&
                command[1] === "image" &&
                command[2] === "load",
            )
              ? {
                  exitCode: 1,
                  stdout: "",
                  stderr: `No such image: ${args[2]}`,
                }
              : {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    Id: `sha256:${"d".repeat(64)}`,
                    Descriptor: {
                      digest: `sha256:${"d".repeat(64)}`,
                      mediaType:
                        "application/vnd.docker.distribution.manifest.v2+json",
                    },
                    Os: "linux",
                    Architecture: "amd64",
                  }),
                  stderr: "",
                },
        ),
      }),
    ).rejects.toThrow();
    expect(readFileSync(input.state, "utf8"), testCase.name).toBe("");
    expect(
      observed.some(
        (command) =>
          command[0] === "bunx" ||
          (command[0] === "docker" && command[1] === "manifest"),
      ),
      testCase.name,
    ).toBeFalse();
  }
});

test("candidate custody mutation and a cached candidate tag are refused before load", async () => {
  for (const scenario of [
    "archive mutation",
    "record mutation",
    "attestation mutation",
    "cached tag",
  ] as const) {
    const input = fixture();
    writeCandidateArtifacts(input);
    const observed: string[][] = [];
    await expect(
      runRunnerImageRelease(candidateBuildOptions(input), {
        ...buildRuntime(
          input,
          async (executable, args) => {
            if (executable === "gh" && args[0] === "attestation") {
              const subject = args[2]!;
              if (scenario === "archive mutation" && basename(subject) === "runner-image.tar") {
                writeFileSync(subject, "replaced after verification\n");
                chmodSync(subject, 0o600);
              }
              if (scenario === "record mutation" && basename(subject) === "candidate.json") {
                writeFileSync(subject, '{"replaced":true}\n');
                chmodSync(subject, 0o600);
              }
              if (scenario === "attestation mutation") {
                const bundle = args[args.indexOf("--bundle") + 1]!;
                writeFileSync(bundle, '{"replaced":true}\n');
                chmodSync(bundle, 0o600);
              }
              return {
                exitCode: 0,
                stdout: JSON.stringify([
                  {
                    attestation: { bundle: "same-candidate-attestation" },
                    verificationResult: { statement: { subject: [{}] } },
                  },
                ]),
                stderr: "",
              };
            }
            throw new Error(`unexpected command: ${executable} ${args.join(" ")}`);
          },
          observed,
          (args) =>
            scenario === "cached tag"
              ? {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    Id: `sha256:${"d".repeat(64)}`,
                    Descriptor: {
                      digest: `sha256:${"d".repeat(64)}`,
                      mediaType:
                        "application/vnd.docker.distribution.manifest.v2+json",
                    },
                    Os: "linux",
                    Architecture: "amd64",
                  }),
                  stderr: "",
                }
              : {
                  exitCode: 1,
                  stdout: "",
                  stderr: `No such image: ${args[2]}`,
                },
        ),
      }),
    ).rejects.toThrow();
    expect(readFileSync(input.state, "utf8")).toBe("");
    expect(
      observed.some(
        (command) =>
          command[0] === "docker" &&
          command[1] === "image" &&
          command[2] === "load",
      ),
    ).toBeFalse();
  }
});

test("candidate handoff requires physical private distinct paths before any writable release preparation", async () => {
  for (const scenario of ["wrong basename", "public mode", "hardlink alias"] as const) {
    const input = fixture();
    writeCandidateArtifacts(input);
    let options = candidateBuildOptions(input);
    if (scenario === "wrong basename") {
      const renamed = join(input.operator, "renamed-image.tar");
      renameSync(input.candidateImage, renamed);
      options = { ...options, candidateImage: renamed };
    } else if (scenario === "public mode") {
      chmodSync(input.candidateImage, 0o644);
    } else {
      rmSync(input.candidateRecord);
      linkSync(input.candidateImage, input.candidateRecord);
    }
    const journalRoot = join(input.operator, "candidate-publication-journal");
    let commands = 0;
    let materializations = 0;
    await expect(
      runRunnerImageRelease(options, {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        nonce: () => "01".repeat(16),
        accountId: "b".repeat(32),
        publicationJournalRoot: journalRoot,
        materializeSource: async () => {
          materializations += 1;
          throw new Error("invalid candidate path reached materialization");
        },
        command: async () => {
          commands += 1;
          throw new Error("invalid candidate path reached child command");
        },
      }),
    ).rejects.toThrow();
    expect(commands, scenario).toBe(0);
    if (scenario === "hardlink alias") {
      expect(materializations, scenario).toBe(0);
      expect(existsSync(journalRoot), scenario).toBeFalse();
      expect(existsSync(input.state), scenario).toBeFalse();
    }
  }
});

test("candidate paths cannot alias config, source pin, evidence, state, or publication coordination", async () => {
  for (const alias of [
    "config",
    "source pin",
    "evidence",
    "state",
    "publication locator",
    "publication lock",
  ] as const) {
    const input = fixture();
    writeCandidateArtifacts(input);
    const journalRoot = join(input.operator, "candidate-alias-coordination");
    const coordination = publicationCoordinationPaths(journalRoot);
    const options = {
      ...candidateBuildOptions(input),
      ...(alias === "config" ? { candidateImage: input.config } : {}),
      ...(alias === "source pin" ? { candidateRecord: input.sourcePin } : {}),
      ...(alias === "evidence" ? { candidateAttestation: input.evidence } : {}),
      ...(alias === "state" ? { candidateImage: input.state } : {}),
      ...(alias === "publication locator"
        ? { candidateRecord: coordination.locator }
        : {}),
      ...(alias === "publication lock"
        ? { candidateAttestation: coordination.lock }
        : {}),
    };
    let commands = 0;
    let materializations = 0;
    await expect(
      runRunnerImageRelease(options, {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        nonce: () => "01".repeat(16),
        accountId: "b".repeat(32),
        publicationJournalRoot: journalRoot,
        materializeSource: async () => {
          materializations += 1;
          throw new Error("candidate alias reached materialization");
        },
        command: async () => {
          commands += 1;
          throw new Error("candidate alias reached child command");
        },
      }),
    ).rejects.toThrow("runner_image_release_path_alias");
    expect(commands, alias).toBe(0);
    expect(materializations, alias).toBe(0);
    expect(existsSync(journalRoot), alias).toBeFalse();
    expect(existsSync(input.evidence), alias).toBeFalse();
    expect(existsSync(input.state), alias).toBeFalse();
  }
});

test("missing bundle, malformed record, and split attestations stop before Docker or publication", async () => {
  for (const scenario of ["missing bundle", "malformed record", "split attestations"] as const) {
    const input = fixture();
    writeCandidateArtifacts(input);
    if (scenario === "missing bundle") rmSync(input.candidateAttestation);
    if (scenario === "malformed record") {
      writePrivate(input.candidateRecord, '{"unexpected":true}\n');
    }
    const observed: string[][] = [];
    await expect(
      runRunnerImageRelease(candidateBuildOptions(input), {
        ...buildRuntime(
          input,
          async (executable, args) => {
            if (executable === "gh" && args[0] === "attestation") {
              return {
                exitCode: 0,
                stdout: JSON.stringify([
                  {
                    attestation: {
                      bundle: scenario === "split attestations"
                        ? basename(args[2]!)
                        : "same-candidate-attestation",
                    },
                    verificationResult: { statement: { subject: [{}] } },
                  },
                ]),
                stderr: "",
              };
            }
            throw new Error(`unexpected command: ${executable} ${args.join(" ")}`);
          },
          observed,
        ),
      }),
    ).rejects.toThrow();
    if (existsSync(input.state)) expect(readFileSync(input.state, "utf8")).toBe("");
    expect(
      observed.some(
        (command) =>
          command[0] === "docker" ||
          command[0] === "bunx",
      ),
      scenario,
    ).toBeFalse();
  }
});

test("candidate post-push descriptor mismatch remains an unknown publication outcome", async () => {
  const input = fixture();
  writeCandidateArtifacts(input);
  const observed: string[][] = [];
  const imageStore = candidateLocalImageStore();
  await expect(
    runRunnerImageRelease(candidateBuildOptions(input), {
      ...buildRuntime(
        input,
        async (executable, args) => {
          if (executable === "gh" && args[0] === "attestation") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                {
                  attestation: { bundle: "same-candidate-attestation" },
                  verificationResult: { statement: { subject: [{}] } },
                },
              ]),
              stderr: "",
            };
          }
          if (
            executable === "bunx" &&
            args[0] === "wrangler" &&
            args[1] === "containers" &&
            args[2] === "push"
          ) {
            return { exitCode: 0, stdout: `Pushed image: ${TRANSPORT_REF}\n`, stderr: "" };
          }
          if (executable === "docker" && args[0] === "manifest") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                Descriptor: {
                  mediaType:
                    "application/vnd.docker.distribution.manifest.v2+json",
                  digest: `sha256:${"e".repeat(64)}`,
                  platform: { os: "linux", architecture: "amd64" },
                },
                SchemaV2Manifest: {
                  schemaVersion: 2,
                  mediaType:
                    "application/vnd.docker.distribution.manifest.v2+json",
                  config: { digest: `sha256:${"f".repeat(64)}` },
                },
              }),
              stderr: "",
            };
          }
          throw new Error(`unexpected command: ${executable} ${args.join(" ")}`);
        },
        observed,
        imageStore.command,
      ),
    }),
  ).rejects.toThrow("publication outcome is incomplete");
  expect(readFileSync(input.state, "utf8")).toContain(
    '"status":"publication-started"',
  );
  const failure = JSON.parse(readFileSync(input.evidence, "utf8"));
  expect(failure).toMatchObject({
    status: "publication-incomplete",
    mutationOutcome: "unknown",
    diagnostic: { message: "runner_image_remote_content_mismatch" },
  });
  expect(
    observed.some(
      (command) =>
        command[0] === "docker" &&
        (command[1] === "buildx" || command[1] === "run" || command[1] === "exec"),
    ),
  ).toBeFalse();
  expect(imageStore.hasFixedTag()).toBeFalse();
});

test("build publishes linux amd64 with generated transport identity and records remote digest", async () => {
  const input = fixture();
  const calls: string[][] = [];
  let pushedConfig = "";
  let buildHasNoProvenance = false;
  const record = (await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, async (_executable, args) => {
      if (args[0] === "buildx") {
        buildHasNoProvenance = args.includes("--provenance=false");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "run" || args[0] === "exec" || args[0] === "rm") {
        return {
          exitCode: 0,
          stdout: `${RUNNER_BOOT_SMOKE_MARKER}\n`,
          stderr: "",
        };
      }
      if (args[1] === "containers" && args[2] === "push") {
        pushedConfig = readFileSync(args[args.indexOf("--config") + 1]!, "utf8");
        return { exitCode: 0, stdout: `Pushed image: ${TRANSPORT_REF}\n`, stderr: "" };
      }
      if (args[0] === "manifest") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Descriptor: {
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              digest: DOCKER_29_SINGLE_MANIFEST_ID,
              platform: { os: "linux", architecture: "amd64" },
            },
            SchemaV2Manifest: {
              schemaVersion: 2,
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              config: { digest: `sha256:${"f".repeat(64)}` },
            },
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    }, calls, () => {
      const digest = buildHasNoProvenance
        ? DOCKER_29_SINGLE_MANIFEST_ID
        : DOCKER_29_PROVENANCE_INDEX_ID;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          Id: digest,
          Descriptor: {
            digest,
            mediaType: buildHasNoProvenance
              ? "application/vnd.docker.distribution.manifest.v2+json"
              : "application/vnd.oci.image.index.v1+json",
          },
          Os: "linux",
          Architecture: "amd64",
        }),
        stderr: "",
      };
    }),
  })) as RunnerImageBuildRecord;
  expect(record).toMatchObject({
    status: "published",
    image: {
      transportTag: TRANSPORT_TAG,
      transportRef: TRANSPORT_REF,
      immutableRef: DOCKER_29_SINGLE_MANIFEST_REF,
    },
    config: {
      previousImage: PREVIOUS,
      expectedActivationSha256: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    },
  });
  const build = calls.find(
    ([executable, command]) => executable === "docker" && command === "buildx",
  );
  expect(build).toContain("--provenance=false");
  expect(build).toContain("linux/amd64");
  expect(pushedConfig).toBe(
    injectPlatformSourcePaths(
      input.configSource,
      join(input.repository, "deploy/platform/entry-worker.ts"),
      join(input.repository, "dashboard/dist"),
    ),
  );
  expect(calls.some((args) => args.some((value) => value.endsWith("/runner/Dockerfile")))).toBeTrue();
  expect(calls.some((args) => args[0] === "cosign" && args[1] === "verify-blob")).toBeTrue();
  expect(
    calls.some((args) =>
      args.some((value) => value.endsWith("refs/heads/v1.12")),
    ),
  ).toBeTrue();
  expect(calls.some((args) => args.includes("images") || args.includes("list"))).toBeFalse();
  expect(statSync(input.evidence).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(input.evidence, "utf8"))).toMatchObject({
    image: { immutableRef: DOCKER_29_SINGLE_MANIFEST_REF },
  });
  const [attempt] = readFileSync(input.state, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)) as [
    { image: { localImageId: string; localDescriptorDigest: string } },
  ];
  expect(attempt.image).toMatchObject({
    localImageId: DOCKER_29_SINGLE_MANIFEST_ID,
    localDescriptorDigest: DOCKER_29_SINGLE_MANIFEST_ID,
  });
});

test("build boots the image's native entrypoint and cleans up before publication", async () => {
  const input = fixture();
  const calls: string[][] = [];
  const localImageId = `sha256:${"6".repeat(64)}`;
  const record = await runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...buildRuntime(input, async (_executable, args) => {
      if (args[0] === "buildx") return { exitCode: 0, stdout: "", stderr: "" };
      if (args[0] === "run" || args[0] === "exec" || args[0] === "rm") {
        return {
          exitCode: 0,
          stdout: `${RUNNER_BOOT_SMOKE_MARKER}\n`,
          stderr: "",
        };
      }
      if (args[1] === "containers" && args[2] === "push") {
        return { exitCode: 0, stdout: `Pushed image: ${TRANSPORT_REF}\n`, stderr: "" };
      }
      if (args[0] === "manifest") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            Descriptor: {
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              digest: `sha256:${"d".repeat(64)}`,
              platform: { os: "linux", architecture: "amd64" },
            },
            SchemaV2Manifest: {
              schemaVersion: 2,
              mediaType: "application/vnd.docker.distribution.manifest.v2+json",
              config: { digest: `sha256:${"f".repeat(64)}` },
            },
          }),
          stderr: "",
        };
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    }, calls, {
      Id: localImageId,
      Descriptor: {
        digest: `sha256:${"d".repeat(64)}`,
        mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      },
      Os: "linux",
      Architecture: "amd64",
    }),
  });
  const runIndex = calls.findIndex((args) => args[0] === "docker" && args[1] === "run");
  const pushIndex = calls.findIndex((args) =>
    args[0] === "bunx" && args[1] === "wrangler" && args[2] === "containers" && args[3] === "push"
  );
  expect(runIndex).toBeGreaterThan(-1);
  expect(pushIndex).toBeGreaterThan(runIndex);
  const runArgs = calls[runIndex]!.slice(2);
  const imageIndex = runArgs.indexOf(localImageId);
  expect(imageIndex).toBeGreaterThan(-1);
  const nameIndex = runArgs.indexOf("--name");
  expect(nameIndex).toBeGreaterThan(-1);
  expect(runArgs[nameIndex + 1]).toMatch(/^takosumi-runner-boot-r-/);
  expect(runArgs.slice(0, imageIndex)).toEqual(expect.arrayContaining([
    "--detach",
    "--pull=never",
    "--rm",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges",
    "--tmpfs",
  ]));
  expect(runArgs.slice(0, imageIndex)).not.toEqual(expect.arrayContaining([
    "--env",
    "-e",
    "--mount",
    "-v",
    "--volume",
    "-p",
    "--publish",
    "--user",
    "--entrypoint",
  ]));
  expect(runArgs.slice(imageIndex + 1)).toEqual([]);
  const execIndex = calls.findIndex((args) => args[0] === "docker" && args[1] === "exec");
  const cleanupIndex = calls.findIndex((args) => args[0] === "docker" && args[1] === "rm");
  expect(execIndex).toBeGreaterThan(runIndex);
  expect(cleanupIndex).toBeGreaterThan(execIndex);
  expect(pushIndex).toBeGreaterThan(cleanupIndex);
  expect(calls[execIndex]![2]).toBe(runArgs[nameIndex + 1]);
  const execArgs = calls[execIndex]!;
  const script = execArgs[execArgs.indexOf("-e") + 1];
  expect(script).not.toContain("import(");
  expect(script).toContain("127.0.0.1:8080/healthz");
  expect(script).toContain("127.0.0.1:8080/runs/");
  expect(script).toContain("takosumi_runtime_inputs__probe");
  expect(script).toContain("PROBE_TOKEN");
  expect(script).toContain('"values":{}');
  expect(script).toContain("sensitive = true");
  expect(script).toContain("ephemeral = true");
  expect(script).toContain("requiredEnvGroups");
  expect(script).toContain("process.getuid");
  expect(script).toContain(RUNNER_BOOT_SMOKE_MARKER);
  expect(record).toMatchObject({
    runtimeInputPlanProof: {
      kind: "takosumi.runner-image-runtime-input-plan-proof@v1",
      image: NEXT,
    },
  });
  const [attempt] = readFileSync(input.state, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line)) as [
    { runtimeInputPlanProof: { kind: string; image: string } },
  ];
  expect(attempt.runtimeInputPlanProof).toEqual(
    record.runtimeInputPlanProof,
  );
});

test("boot smoke failures refuse before a publication attempt or push", async () => {
  const cases = [
    {
      name: "nonzero",
      command: "run",
      result: { exitCode: 1, stdout: "", stderr: "boot failed" },
    },
    {
      name: "malformed output",
      command: "exec",
      result: { exitCode: 0, stdout: "unexpected marker", stderr: "" },
    },
    {
      name: "health failure",
      command: "exec",
      result: { exitCode: 1, stdout: "", stderr: "health failed" },
    },
    {
      name: "multibyte output exceeds byte limit",
      command: "exec",
      result: { exitCode: 0, stdout: `${"あ".repeat(1400)}\n${RUNNER_BOOT_SMOKE_MARKER}\n`, stderr: "" },
    },
  ] as const;
  for (const entry of cases) {
    const input = fixture();
    const calls: string[][] = [];
    await expect(
      runRunnerImageRelease(buildOptions(input, "staging", true), {
        ...buildRuntime(input, async (_executable, args) => {
          if (args[0] === "buildx") return { exitCode: 0, stdout: "", stderr: "" };
          if (args[0] === entry.command) return entry.result;
          if (args[0] === "run") return { exitCode: 0, stdout: "container-id", stderr: "" };
          if (args[0] === "rm" && args[1] === "--force") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          throw new Error(`unexpected command: ${args.join(" ")}`);
        }, calls),
      }),
    ).rejects.toThrow("runner_image_boot_smoke_failed");
    expect(calls.some((args) => args[0] === "bunx" && args[3] === "push"), entry.name).toBeFalse();
    expect(
      calls.some(
        (args) =>
          args[0] === "docker" &&
          args[1] === "rm" &&
          args[2] === "--force",
      ),
      entry.name,
    ).toBeTrue();
    expect(readFileSync(input.state, "utf8"), entry.name).toBe("");
  }

  const input = fixture();
  const calls: string[][] = [];
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      ...buildRuntime(input, async (_executable, args) => {
        if (args[0] === "buildx") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "run") return new Promise(() => {});
        if (args[0] === "rm" && args[1] === "--force") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      }, calls),
      commandTimeoutMilliseconds: 10,
    }),
  ).rejects.toThrow("runner_image_boot_smoke_failed");
  expect(calls.some((args) => args[0] === "bunx" && args[3] === "push")).toBeFalse();
  expect(
    calls.some(
      (args) =>
        args[0] === "docker" &&
        args[1] === "rm" &&
        args[2] === "--force",
    ),
  ).toBeTrue();
  expect(readFileSync(input.state, "utf8")).toBe("");
});

test("boot smoke cleanup failures remain an explicit pre-publication refusal", async () => {
  for (const [cleanupMode, bootState] of [
    ["error", "healthy"],
    ["error", "failed"],
    ["timeout", "healthy"],
    ["timeout", "failed"],
  ] as const) {
    const input = fixture();
    const calls: string[][] = [];
    await expect(
      runRunnerImageRelease(buildOptions(input, "staging", true), {
        ...buildRuntime(input, async (_executable, args) => {
          if (args[0] === "buildx") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "run") {
            return bootState === "healthy"
              ? { exitCode: 0, stdout: "container-id", stderr: "" }
              : { exitCode: 1, stdout: "", stderr: "boot failed" };
          }
          if (args[0] === "exec") {
            return { exitCode: 0, stdout: RUNNER_BOOT_SMOKE_MARKER, stderr: "" };
          }
          if (args[0] === "rm" && args[1] === "--force") {
            return cleanupMode === "timeout"
              ? new Promise(() => {})
              : { exitCode: 1, stdout: "", stderr: "daemon unavailable" };
          }
          throw new Error(`unexpected command: ${args.join(" ")}`);
        }, calls),
        ...(cleanupMode === "timeout"
          ? { commandTimeoutMilliseconds: 10 }
          : {}),
      }),
    ).rejects.toThrow("runner_image_boot_smoke_cleanup_failed");
    expect(calls.some((args) => args[0] === "bunx" && args[3] === "push"), cleanupMode).toBeFalse();
    expect(readFileSync(input.state, "utf8"), cleanupMode).toBe("");
  }
});

test("real Docker-client failures are bounded and reaped before container cleanup", async () => {
  for (const mode of ["timeout", "output"] as const) {
    const input = fixture();
    const bin = join(input.operator, "bin");
    const trace = join(input.operator, "client-trace.jsonl");
    const container = join(input.operator, "temporary-container");
    mkdirSync(bin, { mode: 0o700 });
    const fakeCommand = [
      `#!${process.execPath}`,
      'import { appendFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";',
      'import { basename } from "node:path";',
      `const mode=${JSON.stringify(mode)},trace=${JSON.stringify(trace)},container=${JSON.stringify(container)};`,
      'const args=process.argv.slice(2),command=basename(process.argv[1]);',
      'const record=(value)=>appendFileSync(trace,JSON.stringify(value)+"\\n");',
      'if(command==="curl"){',
      `writeFileSync(args[args.indexOf("--output")+1],args.at(-1).endsWith("_SHA256SUMS")?${JSON.stringify(`${OPENTOFU_SHA256}  tofu_1.12.5_linux_amd64.zip\n`)}:"fixture signature");process.exit(0);}`,
      'if(command==="cosign")process.exit(0);',
      'if(command==="bunx"){record("unexpected-push");process.exit(99);}',
      'if(args[0]==="buildx")process.exit(0);',
      `if(args[0]==="image"){console.log(${JSON.stringify(JSON.stringify({ Id: `sha256:${"d".repeat(64)}`, Descriptor: { digest: `sha256:${"d".repeat(64)}`, mediaType: "application/vnd.docker.distribution.manifest.v2+json" }, Os: "linux", Architecture: "amd64" }))});process.exit(0);}`,
      'if(args[0]==="run"){',
      'record("started");',
      'process.on("SIGTERM",()=>{record("terminated");setTimeout(()=>{writeFileSync(container,String(process.pid));record("late-create");process.exit(0);},100);});',
      'setInterval(()=>{},1000);',
      'if(mode==="output")process.stdout.write("あ".repeat(4000));',
      '}else if(args[0]==="rm"){',
      'if(!existsSync(container)){record("cleanup-before-client-exit");process.exit(42);}',
      'unlinkSync(container);record("cleanup");process.exit(0);',
      '}else{record("unexpected-"+args[0]);process.exit(99);}',
    ].join("\n");
    for (const name of ["curl", "cosign", "docker", "bunx"]) {
      writeFileSync(join(bin, name), fakeCommand, { mode: 0o755 });
    }
    const originalPath = process.env.PATH;
    let failure: unknown;
    try {
      process.env.PATH = `${bin}:${originalPath ?? ""}`;
      await runRunnerImageRelease(buildOptions(input, "staging", true), {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        nonce: () => "01".repeat(16),
        accountId: "b".repeat(32),
        materializeSource: materializeFixtureSource,
        commandTimeoutMilliseconds: 500,
      });
    } catch (error) {
      failure = error;
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
    expect(failure).toMatchObject({
      cause: {
        message: "runner_image_boot_smoke_failed",
        cause: mode === "timeout"
          ? { name: "CommandTimeoutError" }
          : { message: "runner_image_boot_smoke_output_limit_exceeded" },
      },
    });
    expect(readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line)))
      .toEqual(["started", "terminated", "late-create", "cleanup"]);
    expect(existsSync(container)).toBeFalse();
    expect(readFileSync(input.state, "utf8")).toBe("");
  }
});

test.skipIf(process.platform === "win32")(
  "timed-out real command settles when an escaped descendant retains its output pipes",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "runner-release-process-"));
    const descendantPidFile = join(directory, "descendant.pid");
    const parentTerminatedFile = join(directory, "parent-terminated");
    const descendantCode = "setTimeout(() => process.exit(0), 5000)";
    const parentCode = `
      import { spawn } from "node:child_process";
      import { renameSync, writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {
        writeFileSync(${JSON.stringify(parentTerminatedFile)}, "terminated");
        process.exit(0);
      });
      const descendant = spawn(process.execPath, ["-e", ${JSON.stringify(descendantCode)}], {
        detached: true,
        stdio: ["ignore", "inherit", "inherit"],
      });
      descendant.unref();
      const pid = descendant.pid;
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("missing descendant PID");
      const pidFile = ${JSON.stringify(descendantPidFile)};
      const pendingPidFile = pidFile + ".tmp";
      writeFileSync(pendingPidFile, String(pid));
      // The final path is the readiness signal for the descendant and handler.
      renameSync(pendingPidFile, pidFile);
      setInterval(() => {}, 1000);
    `;
    const outcome = runCommand(process.execPath, ["-e", parentCode], directory, 400)
      .then(() => "resolved", (error: unknown) =>
        error instanceof Error ? error.name : "unknown-error"
      );
    let descendantPid: number | undefined;
    try {
      for (let attempt = 0; attempt < 100 && !existsSync(descendantPidFile); attempt++) {
        await Bun.sleep(10);
      }
      expect(existsSync(descendantPidFile)).toBeTrue();
      descendantPid = Number(readFileSync(descendantPidFile, "utf8"));
      expect(Number.isSafeInteger(descendantPid) && descendantPid > 0).toBeTrue();

      const result = await Promise.race([
        outcome,
        Bun.sleep(1_500).then(() => "still-pending"),
      ]);
      expect(existsSync(parentTerminatedFile)).toBeTrue();
      expect(result).toBe("CommandTimeoutError");
    } finally {
      if (descendantPid) {
        try {
          process.kill(descendantPid, "SIGTERM");
        } catch {
          // The finite fixture may already have exited.
        }
      }
      await Promise.race([outcome, Bun.sleep(1_000)]);
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("the manifest command's private Docker config does not mutate process environment", async () => {
  const directory = mkdtempSync(join(tmpdir(), "runner-release-docker-config-"));
  const previous = process.env.DOCKER_CONFIG;
  try {
    process.env.DOCKER_CONFIG = "caller-docker-config";
    const result = await runCommand(
      process.execPath,
      ["-e", "process.stdout.write(process.env.DOCKER_CONFIG ?? '')"],
      directory,
      2_000,
      { dockerConfig: join(directory, "private-docker-config") },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(join(directory, "private-docker-config"));
    expect(process.env.DOCKER_CONFIG).toBe("caller-docker-config");
  } finally {
    if (previous === undefined) delete process.env.DOCKER_CONFIG;
    else process.env.DOCKER_CONFIG = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("build rejects a missing or invalid local image descriptor before publication", async () => {
  for (const localImageInspect of [
    {
      Id: "not-a-digest",
      Descriptor: {
        digest: `sha256:${"d".repeat(64)}`,
        mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      },
      Os: "linux",
      Architecture: "amd64",
    },
    {
      Id: `sha256:${"d".repeat(64)}`,
      Os: "linux",
      Architecture: "amd64",
    },
    {
      Id: `sha256:${"d".repeat(64)}`,
      Descriptor: {
        digest: "not-a-digest",
        mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      },
      Os: "linux",
      Architecture: "amd64",
    },
    {
      Id: `sha256:${"d".repeat(64)}`,
      Descriptor: {
        digest: `sha256:${"d".repeat(64)}`,
        mediaType: "application/octet-stream",
      },
      Os: "linux",
      Architecture: "amd64",
    },
    {
      Id: `sha256:${"d".repeat(64)}`,
      Descriptor: {
        digest: `sha256:${"d".repeat(64)}`,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
      },
      Os: "linux",
      Architecture: "arm64",
    },
  ]) {
    const input = fixture();
    let publicationCommands = 0;
    await expect(
      runRunnerImageRelease(buildOptions(input, "staging", true), {
        ...buildRuntime(
          input,
          async (_executable, args) => {
            if (args[0] === "buildx") {
              return { exitCode: 0, stdout: "", stderr: "" };
            }
            publicationCommands += 1;
            throw new Error(`unexpected command: ${args.join(" ")}`);
          },
          undefined,
          localImageInspect,
        ),
      }),
    ).rejects.toThrow("runner_image_local_identity_invalid");
    expect(publicationCommands).toBe(0);
    expect(JSON.parse(readFileSync(input.evidence, "utf8"))).toMatchObject({
      status: "failed",
      mutationOutcome: "not-started",
      failureBoundary: "pre-mutation",
    });
  }
});

test("build records bounded pre-mutation diagnostics before any publication attempt", async () => {
  const input = fixture();
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      nonce: () => "01".repeat(16),
      accountId: "invalid-account",
      command: async () => {
        throw new Error("must not invoke a child command");
      },
    }),
  ).rejects.toThrow("runner_image_cloudflare_account_id_invalid");
  expect(JSON.parse(readFileSync(input.evidence, "utf8"))).toMatchObject({
    status: "failed",
    mutationOutcome: "not-started",
    failureBoundary: "pre-mutation",
    diagnostic: {
      message: "runner_image_cloudflare_account_id_invalid",
      command: null,
      stdout: "",
      stderr: "",
    },
  });
});

test("publication ambiguity records unknown outcome and never claims a digest", async () => {
  const input = fixture();
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      ...buildRuntime(input, async (_executable, args) => {
        if (args[0] === "buildx") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "run" || args[0] === "exec" || args[0] === "rm") {
          return {
            exitCode: 0,
            stdout: `${RUNNER_BOOT_SMOKE_MARKER}\n`,
            stderr: "",
          };
        }
        if (args[1] === "containers" && args[2] === "push") {
          return { exitCode: 0, stdout: "push accepted without identity", stderr: "" };
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      }),
    }),
  ).rejects.toThrow("publication outcome is incomplete");
  const record = JSON.parse(readFileSync(input.evidence, "utf8"));
  expect(record).toMatchObject({
    status: "publication-incomplete",
    mutationOutcome: "unknown",
    transportTag: TRANSPORT_TAG,
  });
  expect(JSON.stringify(record)).not.toContain("immutableRef");
});

test("a local-tag interleaving race cannot bind different remotely pushed bytes", async () => {
  const input = fixture();
  await expect(
    runRunnerImageRelease(buildOptions(input, "staging", true), {
      ...buildRuntime(input, async (_executable, args) => {
        if (args[0] === "buildx") return { exitCode: 0, stdout: "", stderr: "" };
        if (args[0] === "run" || args[0] === "exec" || args[0] === "rm") {
          return {
            exitCode: 0,
            stdout: `${RUNNER_BOOT_SMOKE_MARKER}\n`,
            stderr: "",
          };
        }
        if (args[1] === "containers" && args[2] === "push") {
          return { exitCode: 0, stdout: `Pushed image: ${TRANSPORT_REF}\n`, stderr: "" };
        }
        if (args[0] === "manifest") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              Descriptor: {
                mediaType: "application/vnd.docker.distribution.manifest.v2+json",
                digest: `sha256:${"e".repeat(64)}`,
                platform: { architecture: "amd64", os: "linux" },
              },
              SchemaV2Manifest: {
                schemaVersion: 2,
                mediaType: "application/vnd.docker.distribution.manifest.v2+json",
                config: { digest: `sha256:${"f".repeat(64)}` },
              },
            }),
            stderr: "",
          };
        }
        throw new Error(`unexpected command: ${args.join(" ")}`);
      }),
    }),
  ).rejects.toThrow("publication outcome is incomplete");
  expect(readFileSync(input.state, "utf8")).not.toContain('"status":"published"');
  expect(readFileSync(input.evidence, "utf8")).toContain(
    "runner_image_remote_content_mismatch",
  );
});

test("verify refuses historical build evidence without the runtime-input Plan proof", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  const unproven = JSON.parse(
    readFileSync(input.buildEvidence, "utf8"),
  ) as Record<string, unknown>;
  delete unproven.runtimeInputPlanProof;
  writePrivate(input.buildEvidence, `${JSON.stringify(unproven)}\n`);
  writePlatformEvidence(input);
  let readbacks = 0;
  await expect(
    runRunnerImageRelease(verifyOptions(input, false), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      command: async () => {
        readbacks += 1;
        throw new Error("unproven evidence must not reach live readback");
      },
    }),
  ).rejects.toThrow("runner_image_runtime_input_plan_proof_required");
  expect(readbacks).toBe(0);
});

test("verify refuses a proved image built by another repository", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  const build = JSON.parse(
    readFileSync(input.buildEvidence, "utf8"),
  ) as Record<string, unknown>;
  const source = build.source as Record<string, unknown>;
  const repository = "https://github.com/example/takosumi.git";
  source.repository = repository;
  source.authoritySha256 = sourceAuthorityDigest(
    repository,
    source.commit as string,
  );
  writePrivate(input.buildEvidence, `${JSON.stringify(build)}\n`);
  writePlatformEvidence(input);
  let readbacks = 0;
  await expect(
    runRunnerImageRelease(verifyOptions(input, false), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      command: async () => {
        readbacks += 1;
        throw new Error("foreign build evidence must not reach live readback");
      },
    }),
  ).rejects.toThrow("runner_image_source_authority_mismatch");
  expect(readbacks).toBe(0);
});

test("verify accepts historical build evidence from a different config path when platform evidence binds the current path", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input, {
    configPath: join(input.operator, "historical-wrangler.toml"),
  });
  writePlatformEvidence(input);
  const record = await runRunnerImageRelease(verifyOptions(input), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    command: verificationCommand().command,
  });
  expect(record).toMatchObject({
    status: "verified",
    image: NEXT,
    platform: { deployedVersionId: DEPLOYED_VERSION },
  });
});

test("verify consumes exact platform evidence and performs no Worker mutation", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  writePlatformEvidence(input);
  const runtime = verificationCommand();
  const sealedConfigSources: string[] = [];
  const record = await runRunnerImageRelease(verifyOptions(input), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    command: async (executable, args) => {
      const configIndex = args.indexOf("--config");
      if (configIndex !== -1) {
        const configPath = args[configIndex + 1]!;
        expect(configPath).not.toBe(input.config);
        sealedConfigSources.push(readFileSync(configPath, "utf8"));
      }
      return runtime.command(executable, args);
    },
  });
  expect(record).toMatchObject({
    status: "verified",
    image: NEXT,
    platform: { deployedVersionId: DEPLOYED_VERSION },
    application: { name: APPLICATION_NAME, image: NEXT, state: "ready" },
  });
  expect(runtime.calls.some((args) => args[1] === "deploy")).toBeFalse();
  const projectedConfig = injectPlatformSourcePaths(
    input.configSource,
    join(input.repository, "deploy/platform/entry-worker.ts"),
    join(input.repository, "dashboard/dist"),
  );
  expect(sealedConfigSources).toEqual([
    projectedConfig,
    projectedConfig,
    projectedConfig,
  ]);
  expect(statSync(input.evidence).mode & 0o777).toBe(0o600);
});

test("verify accepts only a linked completed predecessor-to-target Container rollout", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  writePlatformEvidence(input);
  const probe = verifyLinkedRollout();
  const record = await runRunnerImageRelease(verifyOptions(input), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    command: probe.command,
    readContainerRollout: probe.readContainerRollout,
    wait: async () => { throw new Error(`unexpected Container poll ${JSON.stringify(probe.reads)}`); },
  });
  expect(record).toMatchObject({
    status: "verified",
    image: NEXT,
    platform: { deployedVersionId: DEPLOYED_VERSION },
    application: { id: APPLICATION_ID, image: NEXT, version: 126, state: "ready" },
  });
  expect(probe.reads).toEqual({
    worker: 2, cliList: 2, cliInfo: 2, nativeList: 2, nativeRollout: 2,
  });
  expect(readFileSync(input.evidence, "utf8")).toContain('"status":"verified"');
});

for (const [fault, reason] of [
  ["unlinked", "platform_worker_release_container_rollout_invalid"],
  ["wrong-target", "platform_worker_release_container_rollout_mismatch"],
  ["changed-worker", "platform evidence Worker Version is not serving exactly"],
  ["detail-errors", "platform_worker_release_container_health_invalid"],
] as const) {
  test(`verify refuses a ${fault} Container rollout proof`, async () => {
    const input = fixture(NEXT);
    writeBuildEvidence(input);
    writePlatformEvidence(input);
    const probe = verifyLinkedRollout(fault);
    await expect(runRunnerImageRelease(verifyOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      command: probe.command,
      readContainerRollout: probe.readContainerRollout,
      wait: async () => { throw new Error(`unexpected Container poll ${JSON.stringify(probe.reads)}`); },
    })).rejects.toThrow(reason);
    const evidence = readFileSync(input.evidence, "utf8");
    expect(evidence).toContain('"status":"incomplete"');
    expect(evidence).not.toContain('"status":"verified"');
    expect(probe.reads.worker).toBe(fault === "changed-worker" ? 2 : 1);
  });
}

test("verify rejects partial, cross-repository or forged platform recovery authority before readback", async () => {
  for (const recovery of [
    { recoverySourceCommit: RECONCILER_COMMIT },
    {
      recoverySourceRepository: REPOSITORY,
      recoverySourceCommit: RECONCILER_COMMIT,
      recoverySourceAuthoritySha256: sourceAuthorityDigest(REPOSITORY, COMMIT),
    },
    {
      recoverySourceRepository: "https://github.com/example/takosumi.git",
      recoverySourceCommit: RECONCILER_COMMIT,
      recoverySourceAuthoritySha256: sourceAuthorityDigest(
        "https://github.com/example/takosumi.git",
        RECONCILER_COMMIT,
      ),
    },
  ]) {
    const input = fixture(NEXT);
    writeBuildEvidence(input);
    writePlatformEvidence(input);
    const evidence = JSON.parse(readFileSync(input.platformEvidence, "utf8"));
    writeFileSync(input.platformEvidence, JSON.stringify({ ...evidence, ...recovery }));
    let readbacks = 0;
    await expect(runRunnerImageRelease(verifyOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      command: async () => {
        readbacks += 1;
        throw new Error("invalid recovery must not reach provider");
      },
    })).rejects.toThrow("platform ready evidence has invalid recovery source authority");
    expect(readbacks).toBe(0);
  }
});

test("verify accepts a matching detail state but uses the unique list state", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  writePlatformEvidence(input);
  const runtime = verificationCommand({
    detail: healthyDetail(NEXT, { state: "ready" }),
  });
  const record = await runRunnerImageRelease(verifyOptions(input), {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    command: runtime.command,
  });
  expect(record).toMatchObject({
    status: "verified",
    application: { state: "ready" },
  });
});

test("verify rejects platform config or serving Version not bound to the build transform", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  writePlatformEvidence(input, { configSha256: `sha256:${"0".repeat(64)}` });
  let calls = 0;
  await expect(
    runRunnerImageRelease(verifyOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      command: async () => {
        calls += 1;
        throw new Error("must not read live state");
      },
    }),
  ).rejects.toThrow("platform evidence does not bind");
  expect(calls).toBe(0);

  rmSync(input.platformEvidence);
  writePlatformEvidence(input, {
    configPath: join(input.operator, "other-wrangler.toml"),
  });
  calls = 0;
  await expect(
    runRunnerImageRelease(verifyOptions(input, false), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      command: async () => {
        calls += 1;
        throw new Error("must not read live state");
      },
    }),
  ).rejects.toThrow("platform evidence does not bind");
  expect(calls).toBe(0);

  rmSync(input.platformEvidence);
  writePlatformEvidence(input);
  const runtime = verificationCommand({ servingVersionId: PREDECESSOR_VERSION });
  await expect(
    runRunnerImageRelease(
      { ...verifyOptions(input), evidence: join(input.operator, "second.jsonl") },
      {
        repositoryRoot: input.repository,
        git: gitFor("fix/TASK-0032-runner-image"),
        command: runtime.command,
      },
    ),
  ).rejects.toThrow("Worker Version is not serving exactly");
});

test("verify rejects any config byte beyond the unique runner image replacement", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  writePlatformEvidence(input);
  const changed = input.configSource.replace("max_instances = 1", "max_instances = 2");
  writeFileSync(input.config, changed);
  await expect(
    runRunnerImageRelease(verifyOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
    }),
  ).rejects.toThrow("runner_image_activation_config_not_image_only");
});

test("verify requires exact Container application identity, image, rollout, and health", async () => {
  const scenarios = [
    {
      runtime: verificationCommand({
        summary: healthySummary(NEXT, "other-application"),
      }),
      expected: "missing or ambiguous",
    },
    {
      runtime: verificationCommand({
        summary: healthySummary(PREVIOUS),
        detail: healthyDetail(PREVIOUS, { id: "different" }),
      }),
      expected: "list/detail identity differs",
    },
    {
      runtime: verificationCommand({
        summary: healthySummary(NEXT),
        detail: healthyDetail(PREVIOUS),
      }),
      expected: "list/detail identity differs",
    },
    {
      runtime: verificationCommand({
        summary: healthySummary(NEXT),
        detail: healthyDetail(NEXT, { state: "deploying" }),
      }),
      expected: "list/detail identity differs",
    },
    {
      runtime: verificationCommand({
        summary: healthySummary(NEXT),
        detail: healthyDetail(NEXT, { state: null }),
      }),
      expected: "list/detail identity differs",
    },
    {
      runtime: verificationCommand({
        summary: healthySummary(NEXT),
        detail: healthyDetail(NEXT, { state: 7 }),
      }),
      expected: "list/detail identity differs",
    },
    {
      runtime: verificationCommand({
        summary: healthySummary(
          `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${"9".repeat(64)}`,
        ),
        detail: healthyDetail(
          `registry.cloudflare.com/${"b".repeat(32)}/takosumi-runner@sha256:${"9".repeat(64)}`,
        ),
      }),
      expected: "unexpected image",
    },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const input = fixture(NEXT);
    writeBuildEvidence(input);
    writePlatformEvidence(input);
    await expect(
      runRunnerImageRelease(
        { ...verifyOptions(input), evidence: join(input.operator, `verify-${index}.jsonl`) },
        {
          repositoryRoot: input.repository,
          git: gitFor("fix/TASK-0032-runner-image"),
          command: scenario.runtime.command,
        },
      ),
    ).rejects.toThrow(scenario.expected);
  }
});

test("unsettled Container readback is bounded and records incomplete evidence", async () => {
  const input = fixture(NEXT);
  writeBuildEvidence(input);
  writePlatformEvidence(input);
  const runtime = verificationCommand({
    summary: { ...healthySummary(NEXT), state: "deploying" },
    detail: healthyDetail(NEXT, {
      state: "deploying",
      activeRolloutId: "rollout",
      starting: 1,
    }),
  });
  let waits = 0;
  await expect(
    runRunnerImageRelease(verifyOptions(input), {
      repositoryRoot: input.repository,
      git: gitFor("fix/TASK-0032-runner-image"),
      command: runtime.command,
      wait: async () => {
        waits += 1;
      },
    }),
  ).rejects.toThrow("did not reach exact healthy state");
  expect(waits).toBe(35);
  expect(JSON.parse(readFileSync(input.evidence, "utf8"))).toMatchObject({
    status: "incomplete",
    failure: "container-readback-incomplete",
  });
});


function meteredFixture(): Fixture {
  const input = fixture();
  writeFileSync(join(input.repository, "runner", "Dockerfile.hosted-metered"), `${DOCKERFILE}# hosted metered
`);
  return input;
}

function meteredReport() {
  return {
    kind: RUNNER_IMAGE_METERED_NATIVE_REPORT_KIND,
    profile: "hosted-metered-v1",
    descriptorDigest: `sha256:${"d".repeat(64)}`,
    nativeEntrypoint: "passed",
    childBoundary: "passed",
    kernelCpuAndDrain: "passed",
    authenticatedRunLifecycle: "passed",
  } as const;
}

async function meteredPublicationCommand(executable: string, args: readonly string[]) {
  if (args[0] === "--eval" && args[1]?.includes('Bun.which("docker")')) {
    return { exitCode: 0, stdout: process.execPath, stderr: "" };
  }
  if (executable === "docker" && args[0] === "context") {
    return { exitCode: 0, stdout: args[1] === "show" ? "default\n" : JSON.stringify({ Host: "unix:///run/takosumi-native-test.sock", SkipTLSVerify: false }), stderr: "" };
  }
  const harnessIndex = args.findIndex((arg) => arg.endsWith("/scripts/prove-runner-hosted-metered.ts"));
  if ((executable === "/usr/bin/env" || executable === "/usr/bin/sudo") && harnessIndex >= 0) {
    expect(args).toContain("--ignore-environment");
    expect(args.slice(harnessIndex + 1)).toEqual(["--image", `sha256:${"d".repeat(64)}`, "--descriptor", `sha256:${"d".repeat(64)}`]);
    return { exitCode: 0, stdout: JSON.stringify(meteredReport()), stderr: "" };
  }
  return successfulPublicationCommand(executable, args);
}

function meteredOptions(input: Fixture) {
  return { ...buildOptions(input, "staging", true), profile: "hosted-metered-v1" as const };
}

test("metered profile selects its fixed Dockerfile and records mandatory descriptor-bound native gates", async () => {
  const input = meteredFixture();
  const observed: string[][] = [];
  const record = await runRunnerImageRelease(meteredOptions(input), buildRuntime(input, meteredPublicationCommand, observed));
  expect(record).toMatchObject({
    kind: "takosumi.runner-image-release@v4", profile: "hosted-metered-v1", status: "published",
    meteredNativeProof: { image: NEXT, childBoundary: "passed", kernelCpuAndDrain: "passed", authenticatedRunLifecycle: "passed" },
    runtimeInputPlanProof: { kind: "takosumi.runner-image-runtime-input-plan-proof@v2", profile: "hosted-metered-v1", qualification: "local-native-only", image: NEXT },
  });
  expect(runnerImageRuntimeInputPlanProofFromBuildRecord(record, NEXT)).toBeNull();
  expect(runnerImageBuildRuntimeInputPlanProofFromBuildRecord(record, NEXT)).toMatchObject({ kind: "takosumi.runner-image-runtime-input-plan-proof@v2", qualification: "local-native-only" });
  expect(isRunnerImageRuntimeInputPlanProof((record as { runtimeInputPlanProof: unknown }).runtimeInputPlanProof, NEXT)).toBeFalse();
  expect(isPublishedRunnerImageBuildRecord(record)).toBeTrue();
  expect(observed.some((call) => call.includes(join(input.repository, "runner", "Dockerfile")))).toBeFalse();
  expect(observed.find((call) => call[1] === "buildx")?.some((part) => part.endsWith("/runner/Dockerfile.hosted-metered"))).toBeTrue();
  expect(observed.filter((call) => call.some((part) => part.endsWith("/scripts/prove-runner-hosted-metered.ts")))).toHaveLength(1);
  expect(observed.some((call) => call[0] === "docker" && ["run", "exec"].includes(call[1]!))).toBeFalse();
  const journal = readFileSync(input.state, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(journal).toHaveLength(2);
  for (const entry of journal) expect(entry).toMatchObject({ kind: "takosumi.runner-image-publication-state@v3", profile: "hosted-metered-v1" });
  expect(journal[0].meteredNativeProof).toEqual((record as { meteredNativeProof: unknown }).meteredNativeProof);
});

test("metered native gate failures never append a publication attempt or call the provider", async () => {
  const cases: Array<Record<string, unknown> | string> = [
    {},
    { ...meteredReport(), childBoundary: "unavailable" },
    { ...meteredReport(), descriptorDigest: `sha256:${"e".repeat(64)}` },
    { ...meteredReport(), profile: "standard" },
    { ...meteredReport(), sourceBind: true },
    { ...meteredReport(), kernelCpuAndDrain: undefined },
    "RESULT: PASS",
  ];
  for (const invalid of cases) {
    const input = meteredFixture();
    let touched = false;
    await expect(runRunnerImageRelease(meteredOptions(input), buildRuntime(input, async (executable, args) => {
      if (executable === "/usr/bin/env" || executable === "/usr/bin/sudo") return { exitCode: 0, stdout: typeof invalid === "string" ? invalid : JSON.stringify(invalid), stderr: "" };
      if (executable === "bunx") touched = true;
      return meteredPublicationCommand(executable, args);
    }))).rejects.toThrow("runner image build failed before publication");
    expect(touched).toBeFalse();
    expect(readFileSync(input.state, "utf8")).toBe("");
    expect(readFileSync(input.evidence, "utf8")).not.toContain('"status":"published"');
  }
});

test("standard v3 record cannot carry metered authority and v4 requires all closed proof fields", async () => {
  const input = meteredFixture();
  const record = await runRunnerImageRelease(meteredOptions(input), buildRuntime(input, meteredPublicationCommand)) as Record<string, unknown>;
  const proof = record.meteredNativeProof as Record<string, unknown>;
  for (const invalid of [
    { ...record, kind: "takosumi.runner-image-release@v3" },
    { ...record, profile: undefined },
    { ...record, meteredNativeProof: undefined },
    { ...record, runtimeInputPlanProof: undefined },
    { ...record, runtimeInputPlanProof: { kind: "takosumi.runner-image-runtime-input-plan-proof@v1", image: NEXT } },
    { ...record, runtimeInputPlanProof: { kind: "takosumi.runner-image-runtime-input-plan-proof@v2", profile: "hosted-metered-v1", qualification: "production", image: NEXT } },
    { ...record, meteredNativeProof: { ...proof, image: PREVIOUS } },
    { ...record, meteredNativeProof: { ...proof, childBoundary: "failed" } },
    { ...record, meteredNativeProof: { ...proof, skipped: true } },
  ]) expect(isPublishedRunnerImageBuildRecord(invalid)).toBeFalse();
});

test("a metered unresolved attempt blocks standard builds and reconciles only its own profile and proof", async () => {
  const input = meteredFixture();
  const journalRoot = join(input.operator, "publication-locator");
  const runtime = buildRuntime(input, async (executable, args) => {
    if (executable === "bunx") throw new Error("lost publication acknowledgement");
    return meteredPublicationCommand(executable, args);
  });
  await expect(runRunnerImageRelease(meteredOptions(input), { ...runtime, publicationJournalRoot: journalRoot })).rejects.toThrow("publication outcome is incomplete");
  const [attempt] = readFileSync(input.state, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  await expect(runRunnerImageRelease(buildOptions(input, "staging", true), { ...runtime, publicationJournalRoot: journalRoot })).rejects.toThrow("runner_image_publication_reconciliation_required");
  await expect(runRunnerImageRelease({ ...buildOptions(input), command: "reconcile" }, { ...runtime, publicationJournalRoot: journalRoot })).rejects.toThrow("runner_image_publication_reconciliation_identity_mismatch");
  const reconciled = await runRunnerImageRelease({ ...meteredOptions(input), command: "reconcile", execute: false }, {
    ...buildRuntime(input, meteredPublicationCommand), publicationJournalRoot: journalRoot,
  });
  expect(reconciled).toMatchObject({ kind: "takosumi.runner-image-release@v4", profile: "hosted-metered-v1", meteredNativeProof: attempt.meteredNativeProof });
  expect(isPublishedRunnerImageBuildRecord(reconciled)).toBeTrue();
});

test("metered journal rejects missing proof, unknown fields, and cross-profile resolutions before external commands", async () => {
  const input = meteredFixture();
  const runtime = buildRuntime(input, meteredPublicationCommand);
  await runRunnerImageRelease(meteredOptions(input), runtime);
  const original = readFileSync(input.state, "utf8");
  const [attempt, resolution] = original.trim().split("\n").map((line) => JSON.parse(line));
  for (const entries of [
    [{ ...attempt, meteredNativeProof: undefined }, resolution],
    [{ ...attempt, runtimeInputPlanProof: { kind: "takosumi.runner-image-runtime-input-plan-proof@v1", image: NEXT } }, resolution],
    [{ ...attempt, unknown: true }, resolution],
    [{ ...attempt, source: { ...attempt.source, unknown: true } }, resolution],
    [attempt, { ...resolution, kind: "takosumi.runner-image-publication-state@v2", profile: undefined }],
    [attempt, { ...resolution, status: "reconciled-absent", kind: "takosumi.runner-image-publication-state@v2", profile: undefined }],
  ]) {
    writePrivate(input.state, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    let commands = 0;
    await expect(runRunnerImageRelease(meteredOptions(input), {
      ...runtime, command: async () => { commands += 1; throw new Error("not reached"); },
    })).rejects.toThrow("runner_image_publication_state_invalid");
    expect(commands).toBe(0);
  }
});

test("metered candidate profile substitution fails before Docker load and authenticated bytes preserve the exact report", async () => {
  for (const valid of [false, true]) {
    const input = meteredFixture();
    writeCandidateArtifacts(input);
    if (valid) {
      const candidate = JSON.parse(readFileSync(input.candidateRecord, "utf8"));
      candidate.kind = "takosumi.runner-image-native-candidate@v2";
      candidate.profile = "hosted-metered-v1";
      candidate.source.dockerfileSha256 = sha256(readFileSync(join(input.repository, "runner", "Dockerfile.hosted-metered")));
      candidate.image.tag = `takosumi-runner-hosted-metered-native-candidate:${COMMIT}`;
      candidate.nativeProof = meteredReport();
      writePrivate(input.candidateRecord, JSON.stringify(candidate));
    }
    const imageStore = candidateLocalImageStore(true);
    const calls: string[][] = [];
    const result = runRunnerImageRelease({ ...candidateBuildOptions(input), profile: "hosted-metered-v1" }, buildRuntime(input, successfulCandidatePublicationCommand, calls, imageStore.command));
    if (valid) {
      await expect(result).resolves.toMatchObject({ kind: "takosumi.runner-image-release@v4", profile: "hosted-metered-v1", meteredNativeProof: { image: NEXT, childBoundary: "passed" } });
      expect(calls.some((call) => call[0] === "docker" && call[1] === "image" && call[2] === "load")).toBeTrue();
      expect(calls.some((call) => call.some((part) => part.endsWith("/scripts/prove-runner-hosted-metered.ts")))).toBeFalse();
    } else {
      await expect(result).rejects.toThrow("runner_image_native_candidate_source_mismatch");
      expect(calls.some((call) => call[0] === "docker" || call[0] === "bunx")).toBeFalse();
    }
  }
});


test("metered native subprocess receives no provider credentials while standard tool defaults stay intact", async () => {
  const input = fixture();
  const tokenBefore = process.env.CLOUDFLARE_API_TOKEN;
  const accountBefore = process.env.CLOUDFLARE_ACCOUNT_ID;
  try {
    process.env.CLOUDFLARE_API_TOKEN = "synthetic-local-test-only";
    process.env.CLOUDFLARE_ACCOUNT_ID = "b".repeat(32);
    const result = await runCommand(process.execPath, ["-e", 'process.stdout.write(JSON.stringify({token:!!process.env.CLOUDFLARE_API_TOKEN,account:!!process.env.CLOUDFLARE_ACCOUNT_ID}))'], input.repository, 5_000, { omitProviderCredentials: true });
    expect(JSON.parse(result.stdout)).toEqual({ token: false, account: false });
    const ordinary = await runCommand(process.execPath, ["-e", 'process.stdout.write(JSON.stringify({token:!!process.env.CLOUDFLARE_API_TOKEN,account:!!process.env.CLOUDFLARE_ACCOUNT_ID}))'], input.repository, 5_000);
    expect(JSON.parse(ordinary.stdout)).toEqual({ token: true, account: true });
  } finally {
    if (tokenBefore === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = tokenBefore;
    if (accountBefore === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = accountBefore;
  }
});


test.each(["device-only", "second-inode"] as const)("reviewed repeat recovery preserves immutable predecessors after %s replacement", async (mutation) => {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const prefix = legacyPublicationPrefix(input, 6);
  const recovered = await replaceAndRecoverPublicationJournal(input, journalRoot, prefix);
  if (mutation === "device-only") {
    // Synthetic stale device number represents a remount; retain ino/birthtime.
    const record = JSON.parse(readFileSync(recovered.coordination.recoveryLocator, "utf8"));
    record.journalIdentity.dev = (BigInt(record.journalIdentity.dev) + 1n).toString();
    writePrivate(recovered.coordination.recoveryLocator, `${JSON.stringify(record)}\n`);
  } else {
    renameSync(input.state, join(input.operator, "second-displaced-publication-state.jsonl"));
    writePrivate(input.state, prefix);
  }
  const v3 = readFileSync(recovered.coordination.locator);
  const v4 = readFileSync(recovered.coordination.recoveryLocator);
  const journal = readFileSync(input.state);
  let providerCalls = 0;
  const runtime = {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    publicationJournalRoot: journalRoot,
    command: async () => {
      providerCalls += 1;
      throw new Error("repeat recovery must not call a provider or registry");
    },
  };
  try {
    await expect(runRunnerImageRelease(buildOptions(input), runtime))
      .rejects.toThrow("runner_image_publication_journal_identity_changed");
    await expect(runRunnerImageRelease(recoverJournalOptions(input), runtime))
      .resolves.toMatchObject({ status: "recovered", continuity: "unknown" });
    await expect(runRunnerImageRelease(buildOptions(input), runtime))
      .resolves.toMatchObject({ status: "planned" });
  } finally {
    expect(readFileSync(recovered.coordination.locator)).toEqual(v3);
    expect(readFileSync(recovered.coordination.recoveryLocator)).toEqual(v4);
    expect(readFileSync(input.state)).toEqual(journal);
    expect(providerCalls).toBe(0);
  }
});


async function twiceRecoveredPublicationJournal(source?: (input: Fixture) => string) {
  const input = fixture();
  const journalRoot = join(input.operator, "publication-locator");
  const prefix = source?.(input) ?? legacyPublicationPrefix(input, 6);
  const recovered = await replaceAndRecoverPublicationJournal(input, journalRoot, prefix);
  renameSync(input.state, join(input.operator, "second-displaced-publication-state.jsonl"));
  writePrivate(input.state, prefix);
  const runtime = {
    repositoryRoot: input.repository,
    git: gitFor("fix/TASK-0032-runner-image"),
    publicationJournalRoot: journalRoot,
    command: async () => { throw new Error("local recovery must not call a provider"); },
  };
  await runRunnerImageRelease(recoverJournalOptions(input), runtime);
  const v5 = recovered.coordination.recoveryLocator.replace(".locator-v4.json", ".locator-v5-1.json");
  return { input, journalRoot, prefix, recovered, runtime, v5 };
}

test("repeat recovery retains unresolved attempts and blocks publication before a nonce", async () => {
  const { input, runtime, v5 } = await twiceRecoveredPublicationJournal((fixture) =>
    `${JSON.stringify(publicationAttempt(fixture, { localDescriptorDigest: `sha256:${"d".repeat(64)}` }))}\n`,
  );
  expect(existsSync(v5)).toBeTrue();
  let nonceCalls = 0;
  await expect(runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...runtime,
    accountId: "b".repeat(32),
    nonce: () => { nonceCalls += 1; return "02".repeat(16); },
  })).rejects.toThrow("runner_image_publication_reconciliation_required");
  expect(nonceCalls).toBe(0);
});

test("repeat recovery remains idempotent and can retain a third immutable transition", async () => {
  const { input, runtime, v5, prefix, recovered } = await twiceRecoveredPublicationJournal();
  const original = readFileSync(v5);
  const inode = statSync(v5).ino;
  await expect(runRunnerImageRelease(recoverJournalOptions(input), runtime))
    .resolves.toMatchObject({ status: "already-recovered" });
  expect(readFileSync(v5)).toEqual(original);
  expect(statSync(v5).ino).toBe(inode);
  renameSync(input.state, join(input.operator, "third-displaced-publication-state.jsonl"));
  writePrivate(input.state, prefix);
  await expect(runRunnerImageRelease(recoverJournalOptions(input), runtime))
    .resolves.toMatchObject({ status: "recovered", continuity: "unknown" });
  expect(readFileSync(v5)).toEqual(original);
  expect(readFileSync(recovered.coordination.locator)).toEqual(recovered.predecessorBytes);
  const next = v5.replace("v5-1", "v5-2");
  expect(JSON.parse(readFileSync(next, "utf8"))).toMatchObject({
    kind: "takosumi.runner-image-publication-locator@v5", sequence: 2,
    predecessor: { locatorSha256: sha256(original) },
  });
  await expect(runRunnerImageRelease(buildOptions(input), runtime))
    .resolves.toMatchObject({ status: "planned" });
});

test.each(["changed-history", "predecessor", "foreign-machine", "gap", "missing-v4", "alternate-path", "fsync"] as const)("repeat recovery fails closed on %s", async (mutation) => {
  const { input, runtime, v5, prefix, recovered, journalRoot } = await twiceRecoveredPublicationJournal();
  const originalV3 = readFileSync(recovered.coordination.locator);
  const originalV4 = readFileSync(recovered.coordination.recoveryLocator);
  const next = v5.replace("v5-1", "v5-2");
  if (mutation === "predecessor") {
    const record = JSON.parse(readFileSync(v5, "utf8"));
    record.predecessor.locatorSha256 = `sha256:${"0".repeat(64)}`;
    writePrivate(v5, `${JSON.stringify(record)}\n`);
  } else if (mutation === "foreign-machine") {
    const record = JSON.parse(readFileSync(v5, "utf8"));
    record.hostIdentity.machineIdSha256 = `sha256:${"0".repeat(64)}`;
    writePrivate(v5, `${JSON.stringify(record)}\n`);
  } else if (mutation === "gap") {
    renameSync(v5, next);
  } else if (mutation === "missing-v4") {
    renameSync(recovered.coordination.recoveryLocator, join(input.operator, "displaced-v4.json"));
  } else {
    renameSync(input.state, join(input.operator, "third-displaced-publication-state.jsonl"));
    writePrivate(input.state, mutation === "changed-history" ? prefix.replace("legacy-release-1", "legacy-release-9") : prefix);
  }
  const options = mutation === "alternate-path"
    ? { ...recoverJournalOptions(input), state: join(input.operator, "alternate.jsonl") }
    : recoverJournalOptions(input);
  if (mutation === "alternate-path") writePrivate(options.state!, prefix);
  const before = Object.fromEntries(readdirSync(journalRoot).map(name => [name, readFileSync(join(journalRoot, name))]));
  await expect(runRunnerImageRelease(options, {
    ...runtime,
    ...(mutation === "fsync" ? { publicationRecoveryFsync: async () => { throw new Error("simulated fsync failure"); } } : {}),
  })).rejects.toThrow();
  expect(readFileSync(recovered.coordination.locator)).toEqual(originalV3);
  if (mutation !== "missing-v4") expect(readFileSync(recovered.coordination.recoveryLocator)).toEqual(originalV4);
  expect(Object.fromEntries(readdirSync(journalRoot).map(name => [name, readFileSync(join(journalRoot, name))]))).toEqual(before);
});

test("repeat recovery completes only the explicit durable v5 two-link crash window", async () => {
  const { input, runtime, v5, journalRoot } = await twiceRecoveredPublicationJournal();
  const record = JSON.parse(readFileSync(v5, "utf8"));
  const pending = join(journalRoot, record.pendingName);
  const bytes = readFileSync(v5);
  linkSync(v5, pending);
  await expect(runRunnerImageRelease(buildOptions(input), runtime)).rejects.toThrow();
  expect(existsSync(pending)).toBeTrue();
  await expect(runRunnerImageRelease(recoverJournalOptions(input), runtime))
    .resolves.toMatchObject({ status: "already-recovered" });
  expect(existsSync(pending)).toBeFalse();
  expect(statSync(v5).nlink).toBe(1);
  expect(readFileSync(v5)).toEqual(bytes);
});

test("repeat recovery descriptors reject a sidecar replacement after journal binding", async () => {
  const { input, runtime, v5 } = await twiceRecoveredPublicationJournal();
  const bytes = readFileSync(v5);
  let externalCalls = 0;
  await expect(runRunnerImageRelease(buildOptions(input, "staging", true), {
    ...runtime,
    accountId: "b".repeat(32),
    publicationJournalHook: async (phase) => {
      if (phase === "opened") {
        renameSync(v5, join(input.operator, "displaced-v5.json"));
        writePrivate(v5, bytes.toString());
      }
    },
    command: async () => {
      externalCalls += 1;
      throw new Error("changed locator must refuse before commands");
    },
  })).rejects.toThrow("runner_image_publication_recovery_locator_invalid");
  expect(externalCalls).toBe(0);
});
