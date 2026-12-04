import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AUTH_STAGING_BOOTSTRAP_ENTRY,
  AUTH_STAGING_WORKER_ENTRY,
  buildAuthStagingWorker,
  assertAuthStagingWorkerOutput,
} from "./lib/auth-staging-worker-build.ts";

const root = resolve(import.meta.dir, "..");
const directory = await mkdtemp(join(tmpdir(), "takosumi-auth-stage-build-"));
try {
  for (const entry of [AUTH_STAGING_WORKER_ENTRY, AUTH_STAGING_BOOTSTRAP_ENTRY] as const) {
    const result = await buildAuthStagingWorker(root, entry);
    assertAuthStagingWorkerOutput(result, `auth staging build failed: ${entry}`);
    const bytes = new Uint8Array(await result.outputs[0]!.arrayBuffer());
    const path = join(directory, `${entry}.mjs`);
    await writeFile(path, bytes);
    const check = Bun.spawn([process.execPath, join(root, "scripts/assert-worker-schema-bundle.ts"), path], { cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    if (await check.exited !== 0) throw new Error(`auth staging schema bundle check failed: ${entry}`);
  }
} finally { await rm(directory, { recursive: true, force: true }); }
