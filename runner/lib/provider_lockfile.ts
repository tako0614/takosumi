/** Runner-local Provider lockfile bytes and reviewed Plan continuity. */
import { constants as fsConstants, type Stats } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES } from "./constants.ts";
import type { RunWorkspace } from "./types.ts";
import { digestBytes, isRecord, recordField, stringField } from "./util.ts";

/** Stable runner-local path for the captured post-init lockfile bytes. */
export function providerLockfilePath(workspace: RunWorkspace): string {
  return workspace.providerLockfilePath;
}

/** Separate from the Plan-produced capture: Apply never mutates that artifact. */
export function restoredProviderLockfilePath(workspace: RunWorkspace): string {
  return join(workspace.root, "restored-provider-lockfile.hcl");
}

/**
 * Reads one runner-private provider lockfile through a bounded, no-follow file
 * descriptor. This intentionally applies only to the lockfile relay/capture
 * path; other runner artifacts retain their existing contracts.
 */
export async function readProviderLockfileBytes(
  path: string,
  options: {
    readonly nonRegularError?: string;
    readonly changedError?: string;
  } = {},
): Promise<Uint8Array | undefined> {
  let file: FileHandle;
  try {
    file = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1) {
      throw new Error(
        options.nonRegularError ??
          "OpenTofu provider lockfile is not a physical regular file",
      );
    }
    if (before.size > DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES) {
      throw new Error(
        `OpenTofu provider lockfile exceeds ${DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES} bytes`,
      );
    }
    // Read one byte over the cap through the already-open descriptor. A
    // stat-before-read check alone would allow a concurrently growing file to
    // bypass the size bound.
    const buffer = new Uint8Array(
      DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES + 1,
    );
    let bytesRead = 0;
    while (bytesRead < buffer.byteLength) {
      const read = await file.read(
        buffer,
        bytesRead,
        buffer.byteLength - bytesRead,
        bytesRead,
      );
      if (read.bytesRead === 0) break;
      bytesRead += read.bytesRead;
    }
    if (bytesRead > DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES) {
      throw new Error(
        `OpenTofu provider lockfile exceeds ${DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES} bytes`,
      );
    }
    const bytes = buffer.subarray(0, bytesRead);
    const after = await file.stat();
    if (!sameProviderLockfile(before, after, bytes.byteLength)) {
      throw new Error(
        options.changedError ??
          "OpenTofu provider lockfile changed while it was read",
      );
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function sameProviderLockfile(
  before: Stats,
  after: Stats,
  bytes: number,
): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === bytes &&
    after.size === bytes &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    before.nlink === 1 &&
    after.nlink === 1
  );
}

/**
 * A current DO proves successful private lockfile PUT by an internal header.
 * Only that mode installs exact bytes and uses readonly init. An older DO has
 * no marker, so the legacy init path is allowed but the post-init lock digest
 * must still match the reviewed Plan before provider apply.
 */
export async function restoreReviewedProviderLockfile(
  workspace: RunWorkspace,
  moduleDir: string,
  request: unknown,
  restoredProviderLockDigest?: string,
): Promise<{ readonly digest?: string; readonly readonlyInit: boolean }> {
  const planRun = recordField(request, "planRun");
  const artifact = recordField(planRun, "providerLockArtifact");
  const rawDigest = stringField(planRun, "providerLockDigest");
  if (artifact === undefined || artifact === null) {
    if (restoredProviderLockDigest !== undefined) {
      throw new Error("provider lock restore marker has no reviewed artifact");
    }
    if (artifact === null && rawDigest !== undefined) {
      throw new Error(
        "provider-free reviewed Plan has an unexpected lock digest",
      );
    }
    if (rawDigest !== undefined && !/^sha256:[0-9a-f]{64}$/u.test(rawDigest)) {
      throw new Error("reviewed Plan provider lock digest is invalid");
    }
    return { digest: rawDigest, readonlyInit: false };
  }
  const planRunId = stringField(planRun, "id");
  const artifactKind = stringField(artifact, "kind");
  if (
    !isRecord(artifact) ||
    (artifactKind !== "object-storage" && artifactKind !== "local") ||
    (artifactKind === "local" &&
      (!planRunId ||
        stringField(artifact, "ref") !==
          `local-opentofu://runs/${planRunId}/provider-lockfile`))
  ) {
    throw new Error("reviewed Plan provider lock artifact is invalid");
  }
  const artifactDigest = stringField(artifact, "digest");
  if (
    !rawDigest ||
    !/^sha256:[0-9a-f]{64}$/u.test(rawDigest) ||
    artifactDigest !== rawDigest
  ) {
    throw new Error("reviewed Plan provider lock digest is invalid");
  }
  if (restoredProviderLockDigest === undefined) {
    // A pre-rollout DO never attempted the PUT. No absence-of-file inference:
    // the fallback is selected solely by the private transport marker.
    return { digest: rawDigest, readonlyInit: false };
  }
  if (restoredProviderLockDigest !== rawDigest) {
    throw new Error("provider lock restore marker differs from reviewed Plan");
  }
  const restored = await readProviderLockfileBytes(
    restoredProviderLockfilePath(workspace),
  );
  if (!restored || (await digestBytes(restored)) !== rawDigest) {
    throw new Error(
      "reviewed Plan provider lock bytes were not restored exactly",
    );
  }
  const target = join(moduleDir, ".terraform.lock.hcl");
  const existing = await readProviderLockfileBytes(target);
  if (existing !== undefined) {
    if ((await digestBytes(existing)) !== rawDigest) {
      throw new Error(
        "source module lockfile conflicts with reviewed Plan lockfile",
      );
    }
  } else {
    const file = await open(
      target,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(restored);
    } finally {
      await file.close();
    }
  }
  return { digest: rawDigest, readonlyInit: true };
}

export async function captureProviderLockfile(
  workspace: RunWorkspace,
  moduleDir: string,
): Promise<
  | {
      readonly digest: string;
      readonly sizeBytes: number;
      readonly text: string;
    }
  | undefined
> {
  const sourcePath = join(moduleDir, ".terraform.lock.hcl");
  // A run workspace may be reused after an interrupted request. Never let a
  // stale copy make a provider-free plan look portable.
  await rm(providerLockfilePath(workspace), { force: true });
  const bytes = await readProviderLockfileBytes(sourcePath, {
    nonRegularError:
      "OpenTofu dependency lock is not a physical regular file after init",
    changedError: "OpenTofu provider lockfile changed while it was captured",
  });
  if (bytes === undefined) return undefined;
  const digest = await digestBytes(bytes);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  await writeProviderLockfileCapture(providerLockfilePath(workspace), bytes);
  return { digest, sizeBytes: bytes.byteLength, text };
}

async function writeProviderLockfileCapture(
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  // O_EXCL prevents a replacement final-component symlink (or another stale
  // path) from redirecting the captured bytes. The caller removes the prior
  // copy first so a successful capture still has the old overwrite semantics
  // and 0600 mode.
  const destination = await open(
    path,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    let bytesWritten = 0;
    while (bytesWritten < bytes.byteLength) {
      const result = await destination.write(
        bytes,
        bytesWritten,
        bytes.byteLength - bytesWritten,
      );
      if (result.bytesWritten === 0) {
        throw new Error("OpenTofu provider lockfile capture write made no progress");
      }
      bytesWritten += result.bytesWritten;
    }
  } finally {
    await destination.close();
  }
}
