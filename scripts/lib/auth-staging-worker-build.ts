import { join } from "node:path";

export const AUTH_STAGING_WORKER_ENTRY = "entry-worker.ts";
export const AUTH_STAGING_BOOTSTRAP_ENTRY = "staging-bootstrap.ts";

type AuthStagingWorkerEntry =
  | typeof AUTH_STAGING_WORKER_ENTRY
  | typeof AUTH_STAGING_BOOTSTRAP_ENTRY;

/** The build inputs shared by release and its portable artifact check. */
export function buildAuthStagingWorker(root: string, entry: AuthStagingWorkerEntry) {
  return Bun.build({
    entrypoints: [join(root, "deploy/accounts-cloudflare/src", entry)],
    target: "browser",
    format: "esm",
    external: ["cloudflare:workers"],
  });
}

export function assertAuthStagingWorkerOutput(
  build: Awaited<ReturnType<typeof buildAuthStagingWorker>>,
  failure: string,
): void {
  if (!build.success || build.outputs.length !== 1) throw new Error(failure);
}
