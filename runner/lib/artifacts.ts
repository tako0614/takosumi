// runner/lib/artifacts.ts
//
// Run workspace layout + artifact HTTP handlers (tfplan / tfplan-json / tfstate) + module-info/state restore.
//
// Pure code-motion out of runner/entrypoint.ts (P3 god-file split). No
// behavior change; see runner/entrypoint.ts for the re-exported public surface.
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { constants as fsConstants, type Stats } from "node:fs";
import { join } from "node:path";
import type { RunWorkspace } from "./types.ts";
import {
  RUN_ROOT,
  DEFAULT_PLAN_JSON_ARTIFACT_MAX_BYTES,
  DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES,
} from "./constants.ts";
import { isRecord, safeRunId, digestBytes } from "./util.ts";
import { readResponseBytesWithCap } from "./transport.ts";

// Stores the full `tofu show -json tfplan` JSON next to the plan binary so the
// DO/relay can promote it. The DO already promotes the tfplan binary; the
// plan-JSON sits beside it under the run root and is surfaced via the
// /artifacts/tfplan-json route below.
export interface PlanJsonArtifactWriteResult {
  readonly written: boolean;
  readonly sizeBytes: number;
  readonly maxBytes: number;
}

export async function writePlanJsonArtifact(
  workspace: RunWorkspace,
  planJson: string,
): Promise<PlanJsonArtifactWriteResult> {
  const bytes = new TextEncoder().encode(planJson);
  const maxBytes = planJsonArtifactMaxBytes();
  if (bytes.byteLength > maxBytes) {
    return { written: false, sizeBytes: bytes.byteLength, maxBytes };
  }
  await mkdir(workspace.root, { recursive: true });
  await writeFile(planJsonPath(workspace), bytes);
  return { written: true, sizeBytes: bytes.byteLength, maxBytes };
}

export function planJsonPath(workspace: RunWorkspace): string {
  return join(workspace.root, "tfplan.json");
}

/** Stable runner-local path for the captured post-init lockfile bytes. */
export function providerLockfilePath(workspace: RunWorkspace): string {
  return workspace.providerLockfilePath;
}

/** Separate from the Plan-produced capture: Apply never mutates that artifact. */
export function restoredProviderLockfilePath(workspace: RunWorkspace): string {
  return join(workspace.root, "restored-provider-lockfile.hcl");
}

/** Read optional module dependency lock text for post-init provider checks. */
export async function readDependencyLockIfPresent(
  moduleDir: string,
): Promise<string | undefined> {
  try {
    return await readFile(join(moduleDir, ".terraform.lock.hcl"), "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (code === "ENOENT") return undefined;
    throw error;
  }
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

function planJsonArtifactMaxBytes(): number {
  const raw = Bun.env.TAKOSUMI_PLAN_JSON_ARTIFACT_MAX_BYTES;
  const parsed = typeof raw === "string" ? Number(raw) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_PLAN_JSON_ARTIFACT_MAX_BYTES;
}

export async function handlePlanJsonArtifactRequest(
  runId: string,
  request: Request,
): Promise<Response> {
  if (request.method !== "GET") {
    return Response.json(
      { error: "method not allowed" },
      { status: 405, headers: { allow: "GET" } },
    );
  }
  try {
    const bytes = await readFile(planJsonPath(workspaceForRun(runId)));
    return new Response(bytes, {
      headers: {
        "content-type": "application/json",
        "content-length": String(bytes.byteLength),
      },
    });
  } catch {
    return Response.json(
      { error: "plan-json artifact not found" },
      { status: 404 },
    );
  }
}

export async function handlePlanArtifactRequest(
  runId: string,
  request: Request,
): Promise<Response> {
  const workspace = workspaceForRun(runId);
  if (request.method === "GET") {
    try {
      const bytes = await readFile(workspace.planPath);
      return new Response(bytes, {
        headers: {
          "content-type": "application/vnd.opentofu.plan",
          "content-length": String(bytes.byteLength),
        },
      });
    } catch {
      return Response.json(
        { error: "plan artifact not found" },
        { status: 404 },
      );
    }
  }
  if (request.method === "PUT") {
    await mkdir(workspace.root, { recursive: true });
    const bytes = new Uint8Array(await request.arrayBuffer());
    await writeFile(workspace.planPath, bytes);
    return Response.json({
      runId,
      artifact: "tfplan",
      digest: await digestBytes(bytes),
      sizeBytes: bytes.byteLength,
    });
  }
  return Response.json(
    { error: "method not allowed" },
    { status: 405, headers: { allow: "GET, PUT" } },
  );
}

/**
 * Serves the exact post-init `.terraform.lock.hcl` bytes to the host relay.
 * This route is runner-private: the Durable Object pulls it immediately and
 * stores an encrypted immutable artifact; it is never part of a public Run
 * projection. There is intentionally no PUT variant, so callers cannot
 * replace the post-init bytes after capture.
 */
export async function handleProviderLockfileArtifactRequest(
  runId: string,
  request: Request,
): Promise<Response> {
  if (request.method !== "GET") {
    return Response.json(
      { error: "method not allowed" },
      { status: 405, headers: { allow: "GET" } },
    );
  }
  try {
    const bytes = await readProviderLockfileBytes(
      providerLockfilePath(workspaceForRun(runId)),
    );
    if (bytes === undefined) {
      return Response.json(
        { error: "provider lockfile artifact not found" },
        { status: 404 },
      );
    }
    return new Response(bytes.slice().buffer as ArrayBuffer, {
      headers: {
        "content-type": "application/vnd.opentofu.lock.hcl",
        "content-length": String(bytes.byteLength),
      },
    });
  } catch {
    return Response.json(
      { error: "provider lockfile artifact not found" },
      { status: 404 },
    );
  }
}

/** Private, bounded Plan-lock restore before an Apply/Destroy run is dispatched. */
export async function handleProviderLockfileRestoreRequest(
  runId: string,
  request: Request,
): Promise<Response> {
  if (request.method !== "PUT") {
    return Response.json(
      { error: "method not allowed" },
      { status: 405, headers: { allow: "PUT" } },
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await readResponseBytesWithCap(
      request,
      DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES,
      "provider lockfile restore",
    );
  } catch {
    return Response.json(
      { error: "provider lockfile restore exceeds limit" },
      { status: 413 },
    );
  }
  const workspace = workspaceForRun(runId);
  const path = restoredProviderLockfilePath(workspace);
  await mkdir(workspace.root, { recursive: true, mode: 0o700 });
  let file: FileHandle | undefined;
  try {
    file = await open(
      path,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : "";
    if (code !== "EEXIST") throw error;
    const existing = await readProviderLockfileBytes(path).catch(
      () => undefined,
    );
    if (
      existing === undefined ||
      !Buffer.from(existing).equals(Buffer.from(bytes))
    ) {
      return Response.json(
        { error: "provider lockfile restore conflict" },
        { status: 409 },
      );
    }
    return Response.json({
      runId,
      digest: await digestBytes(bytes),
      sizeBytes: bytes.byteLength,
    });
  }
  try {
    await file.writeFile(bytes);
  } catch (error) {
    await file.close();
    await rm(path, { force: true });
    throw error;
  }
  await file.close();
  return Response.json({
    runId,
    digest: await digestBytes(bytes),
    sizeBytes: bytes.byteLength,
  });
}

export function workspaceForRun(runId: string): RunWorkspace {
  const root = join(RUN_ROOT, safeRunId(runId));
  const sourceRoot = join(root, "source");
  return {
    root,
    sourceRoot,
    moduleDir: sourceRoot,
    planPath: join(root, "tfplan"),
    providerLockfilePath: join(root, "provider-lockfile.hcl"),
    restoredStatePath: join(root, "restored.tfstate"),
    moduleInfoPath: join(root, "module-info.json"),
    generatedRootDir: join(root, "generated-root"),
    childModuleDir: join(root, "generated-root", "module"),
    artifactDir: join(root, "artifact"),
  };
}

export async function handleStateArtifactRequest(
  runId: string,
  request: Request,
): Promise<Response> {
  const workspace = workspaceForRun(runId);
  if (request.method === "GET") {
    const moduleDir = await readModuleDir(workspace);
    try {
      const bytes = await readFile(join(moduleDir, "terraform.tfstate"));
      return new Response(bytes, {
        headers: {
          "content-type": "application/json",
          "content-length": String(bytes.byteLength),
        },
      });
    } catch {
      return Response.json(
        { error: "state artifact not found" },
        { status: 404 },
      );
    }
  }
  if (request.method === "PUT") {
    await mkdir(workspace.root, { recursive: true });
    const bytes = new Uint8Array(await request.arrayBuffer());
    await writeFile(workspace.restoredStatePath, bytes);
    return Response.json({
      runId,
      artifact: "tfstate",
      digest: await digestBytes(bytes),
      sizeBytes: bytes.byteLength,
    });
  }
  return Response.json(
    { error: "method not allowed" },
    { status: 405, headers: { allow: "GET, PUT" } },
  );
}

export async function writeModuleInfo(
  workspace: RunWorkspace,
  moduleDir: string,
): Promise<void> {
  await writeFile(
    workspace.moduleInfoPath,
    `${JSON.stringify({ moduleDir })}\n`,
  );
}

export async function readModuleDir(workspace: RunWorkspace): Promise<string> {
  try {
    const parsed = JSON.parse(
      await readFile(workspace.moduleInfoPath, "utf8"),
    ) as unknown;
    if (isRecord(parsed) && typeof parsed.moduleDir === "string") {
      return parsed.moduleDir;
    }
  } catch {
    // Fall through to the default root-module state path.
  }
  return workspace.sourceRoot;
}

export async function restoreUploadedState(
  workspace: RunWorkspace,
  moduleDir: string,
): Promise<void> {
  try {
    const bytes = await readFile(workspace.restoredStatePath);
    await writeFile(join(moduleDir, "terraform.tfstate"), bytes);
  } catch {
    // No previous state exists for first create plans.
  }
}
