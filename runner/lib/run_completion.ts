/**
 * Private, value-free custody for a local HTTP Apply/Destroy dispatch. The
 * claim lives outside the mutable tofu workspace: losing an HTTP response can
 * never grant a second provider dispatch for the same Run.
 */
import { constants as fsConstants } from "node:fs";
import {
  link,
  lstat,
  open,
  readFile,
  rm,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_MUTATION_RUN_ID_PATTERN } from "./constants.ts";
import { digestBytes, isRecord } from "./util.ts";
import { readModuleDir, workspaceForRun } from "./artifacts.ts";
import {
  cacheSuccessfulResult,
  materializeSuccessfulResult,
  readCachedSuccessfulResult,
} from "./local_mutation_result.ts";
import {
  createExclusive,
  custodyDirectory,
  ensureCustodyDirectory,
  isErrno,
  occupied,
  readBounded,
  readDurable,
  type LocalMutationSyncFault,
} from "./local_mutation_custody_files.ts";
export { ensureCustodyDirectory, type LocalMutationSyncFault };

type MutationAction = "apply" | "destroy";
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;

interface Claim {
  readonly kind: "takosumi.local-mutation-claim@v1";
  readonly runId: string;
  readonly action: MutationAction;
  readonly requestDigest: string;
  readonly restoredProviderLockDigest?: string;
  readonly reservationDigest?: string;
}

interface Completion extends Claim {
  readonly outcome: "provider_failed" | "other";
  readonly stateDigest?: string;
  readonly errorCode?: string;
  readonly providerInstallation?: readonly Record<string, unknown>[];
}

export interface PreparationCompletion {
  readonly kind: "takosumi.local-mutation-completion@v2";
  readonly runId: string;
  readonly action: MutationAction;
  readonly requestDigest: string;
  readonly restoredProviderLockDigest?: string;
  readonly processInstanceId: string;
  readonly attemptDigest: string;
  readonly epoch: number;
  readonly outcome: "provider_failed" | "other" | "succeeded";
  readonly stateDigest?: string;
  readonly resultDigest?: string;
  readonly outputDigest?: string;
  readonly errorCode?: string;
  readonly providerInstallation?: readonly Record<string, unknown>[];
}

// An unfinished v2 preparation is transferable only inside this exact serving
// process. A replacement runner process cannot prove that an old tar/source
// child has stopped writing to the shared workspace, so it must refuse it.
const LOCAL_PROCESS_INSTANCE_ID = crypto.randomUUID();
const MAX_PREPARATION_EPOCH = 64;
interface PreparationClaim {
  readonly kind: "takosumi.local-mutation-preparation@v2";
  readonly runId: string;
  readonly action: MutationAction;
  readonly requestDigest: string;
  readonly restoredProviderLockDigest?: string;
  readonly processInstanceId: string;
  readonly attemptDigest: string;
  readonly epoch: 1;
}
interface PreparationOwner {
  readonly kind: "takosumi.local-mutation-preparation-owner@v2";
  readonly runId: string;
  readonly requestDigest: string;
  readonly processInstanceId: string;
  readonly attemptDigest: string;
  readonly epoch: number;
}

const runGateTails = new Map<string, Promise<void>>();

/** Serialize whole same-run HTTP mutations, including body reads and child exit. */
export async function withLocalMutationGate<T>(
  runId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const preceding = runGateTails.get(runId);
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  runGateTails.set(runId, tail);
  if (preceding) await preceding;
  try {
    return await operation();
  } finally {
    release();
    if (runGateTails.get(runId) === tail) runGateTails.delete(runId);
  }
}

async function recordPaths(
  runId: string,
): Promise<{ claim: string; completion: string }> {
  const name = (await digestBytes(new TextEncoder().encode(runId))).slice(7);
  const root = custodyDirectory();
  return {
    claim: join(root, `${name}.claim.json`),
    completion: join(root, `${name}.completion.json`),
  };
}

export async function mutationRequestDigest(
  runId: string,
  action: MutationAction,
  request: unknown,
  restoredProviderLockDigest?: string,
): Promise<string> {
  // The raw request, including credentials, is never persisted. A digest of
  // exact semantic dispatch authority is deliberately conservative. Private
  // Run file grants are authenticated, short-lived bearer values that may be
  // reminted before dispatch; slot and endpoint remain pinned in the digest.
  const semanticRequest = requestWithStablePrivateRunFileAuthority(request);
  return await digestBytes(
    new TextEncoder().encode(
      JSON.stringify({ runId, action, request: semanticRequest, restoredProviderLockDigest }),
    ),
  );
}

function requestWithStablePrivateRunFileAuthority(request: unknown): unknown {
  if (!isRecord(request) || request.privateRunFiles === undefined) return request;
  if (!Array.isArray(request.privateRunFiles)) {
    throw new Error("private Run file authority is malformed");
  }
  const seen = new Set<string>();
  const privateRunFiles = request.privateRunFiles.map((entry) => {
    if (!isRecord(entry) || Object.keys(entry).length !== 3 ||
      !Object.prototype.hasOwnProperty.call(entry, "slot") ||
      !Object.prototype.hasOwnProperty.call(entry, "endpoint") ||
      !Object.prototype.hasOwnProperty.call(entry, "grant")) {
      throw new Error("private Run file authority is malformed");
    }
    const { slot, endpoint, grant } = entry;
    if (typeof slot !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(slot) || seen.has(slot) ||
      typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > 2_048 ||
      typeof grant !== "string" || grant.length === 0 || grant.length > 16_384) {
      throw new Error("private Run file authority is invalid");
    }
    seen.add(slot);
    return { slot, endpoint };
  });
  return { ...request, privateRunFiles };
}

function matchesClaim(value: unknown, claim: Claim): value is Claim {
  return (
    isRecord(value) &&
    value.kind === claim.kind &&
    value.runId === claim.runId &&
    value.action === claim.action &&
    value.requestDigest === claim.requestDigest &&
    value.restoredProviderLockDigest === claim.restoredProviderLockDigest &&
    (claim.reservationDigest === undefined ||
      value.reservationDigest === claim.reservationDigest)
  );
}

export function validAttemptId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f-]{36}$/u.test(value);
}

function ownerPath(claimPath: string, epoch: number): string {
  return `${claimPath}.owner-${epoch}.json`;
}

function readyPath(claimPath: string, epoch: number): string {
  return `${claimPath}.ready-${epoch}.json`;
}

function isPreparationClaim(value: unknown, runId: string): value is PreparationClaim {
  return isRecord(value) &&
    value.kind === "takosumi.local-mutation-preparation@v2" &&
    value.runId === runId &&
    (value.action === "apply" || value.action === "destroy") &&
    typeof value.requestDigest === "string" && DIGEST_PATTERN.test(value.requestDigest) &&
    (value.restoredProviderLockDigest === undefined ||
      (typeof value.restoredProviderLockDigest === "string" && DIGEST_PATTERN.test(value.restoredProviderLockDigest))) &&
    typeof value.processInstanceId === "string" && validAttemptId(value.processInstanceId) &&
    typeof value.attemptDigest === "string" && DIGEST_PATTERN.test(value.attemptDigest) &&
    value.epoch === 1;
}

async function currentPreparationOwner(
  claimPath: string,
  claim: PreparationClaim,
  historicalAttempts?: Set<string>,
  syncFault?: LocalMutationSyncFault,
): Promise<PreparationOwner | undefined> {
  const attempts = new Set<string>([claim.attemptDigest]);
  let current: PreparationOwner = {
    kind: "takosumi.local-mutation-preparation-owner@v2",
    runId: claim.runId,
    requestDigest: claim.requestDigest,
    processInstanceId: claim.processInstanceId,
    attemptDigest: claim.attemptDigest,
    epoch: 1,
  };
  for (let epoch = 2; epoch <= MAX_PREPARATION_EPOCH + 1; epoch++) {
    const path = ownerPath(claimPath, epoch);
    const next = await readDurable(path, syncFault);
    if (next === undefined) {
      if (await occupied(path)) return undefined;
      for (const attempt of attempts) historicalAttempts?.add(attempt);
      return current;
    }
    if (!isRecord(next) ||
      next.kind !== current.kind ||
      next.runId !== claim.runId ||
      next.requestDigest !== claim.requestDigest ||
      next.processInstanceId !== claim.processInstanceId ||
      typeof next.attemptDigest !== "string" || !DIGEST_PATTERN.test(next.attemptDigest) ||
      next.epoch !== epoch || attempts.has(next.attemptDigest)) return undefined;
    attempts.add(next.attemptDigest);
    current = next as unknown as PreparationOwner;
  }
  return undefined;
}

function matchesPreparationReady(record: unknown, owner: PreparationOwner): boolean {
  return isRecord(record) &&
    record.kind === "takosumi.local-mutation-preparation-ready@v2" &&
    record.runId === owner.runId &&
    record.requestDigest === owner.requestDigest &&
    record.processInstanceId === owner.processInstanceId &&
    record.attemptDigest === owner.attemptDigest &&
    record.epoch === owner.epoch;
}

async function preparationReady(
  claimPath: string,
  owner: PreparationOwner,
  syncFault?: LocalMutationSyncFault,
): Promise<boolean> {
  return matchesPreparationReady(
    await readDurable(readyPath(claimPath, owner.epoch), syncFault),
    owner,
  );
}

async function resetPreparationWorkspace(runId: string): Promise<void> {
  const workspace = workspaceForRun(runId);
  await rm(workspace.root, { recursive: true, force: true });
}

/** Caller must hold withLocalMutationGate for the entire acquisition/reset. */
export async function reserveLocalMutationPreparation(
  runId: string,
  action: MutationAction,
  request: unknown,
  attemptId: string,
  restoredProviderLockDigest?: string,
  syncFault?: LocalMutationSyncFault,
): Promise<number | undefined> {
  if (!LOCAL_MUTATION_RUN_ID_PATTERN.test(runId) || !validAttemptId(attemptId)) return undefined;
  const requestDigest = await mutationRequestDigest(runId, action, request, restoredProviderLockDigest);
  const attemptDigest = await digestBytes(new TextEncoder().encode(attemptId));
  await ensureCustodyDirectory(true);
  const paths = await recordPaths(runId);
  const initial: PreparationClaim = {
    kind: "takosumi.local-mutation-preparation@v2",
    runId, action, requestDigest,
    ...(restoredProviderLockDigest ? { restoredProviderLockDigest } : {}),
    processInstanceId: LOCAL_PROCESS_INSTANCE_ID,
    attemptDigest,
    epoch: 1,
  };
  const created = await createExclusive(paths.claim, initial, syncFault);
  // Successful exclusive creation already synced the file and its directory.
  // An existing claim may be visible after an interrupted or failed sync.
  const value = created
    ? await readBounded(paths.claim)
    : await readDurable(paths.claim, syncFault);
  if (!isPreparationClaim(value, runId) ||
    value.action !== action || value.requestDigest !== requestDigest ||
    value.restoredProviderLockDigest !== restoredProviderLockDigest ||
    value.processInstanceId !== LOCAL_PROCESS_INSTANCE_ID ||
    (created && value.attemptDigest !== attemptDigest) ||
    await occupied(`${paths.claim}.dispatched`)) return undefined;
  const historicalAttempts = new Set<string>();
  const current = await currentPreparationOwner(paths.claim, value, historicalAttempts, syncFault);
  if (!current) return undefined;
  let owner = current;
  if (current.attemptDigest !== attemptDigest) {
    if (current.epoch >= MAX_PREPARATION_EPOCH || historicalAttempts.has(attemptDigest)) return undefined;
    owner = { ...current, attemptDigest, epoch: current.epoch + 1 };
    if (!(await createExclusive(ownerPath(paths.claim, owner.epoch), owner, syncFault))) return undefined;
  }
  if (!(await preparationReady(paths.claim, owner, syncFault))) {
    const ready = readyPath(paths.claim, owner.epoch);
    if (await occupied(ready)) return undefined;
    await resetPreparationWorkspace(runId);
    if (!(await createExclusive(ready, {
      kind: "takosumi.local-mutation-preparation-ready@v2",
      runId, requestDigest, processInstanceId: LOCAL_PROCESS_INSTANCE_ID,
      attemptDigest: owner.attemptDigest, epoch: owner.epoch,
    }, syncFault))) return undefined;
    if (!matchesPreparationReady(await readBounded(ready), owner)) return undefined;
  }
  // The claim and ready marker are now durable. Recheck the current owner
  // before returning the epoch, under the same-run gate.
  const verified = await currentPreparationOwner(paths.claim, value, undefined, syncFault);
  if (!verified || verified.epoch !== owner.epoch ||
    verified.attemptDigest !== owner.attemptDigest) return undefined;
  return owner.epoch;
}

export async function inspectLocalMutationPreparation(runId: string): Promise<"absent" | "legacy" | "indeterminate" | PreparationOwner> {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(runId)) return "indeterminate";
  if (!(await ensureCustodyDirectory(false))) return "absent";
  const paths = await recordPaths(runId);
  const value = await readBounded(paths.claim);
  if (value === undefined) return (await occupied(paths.claim)) ? "indeterminate" : "absent";
  if (isRecord(value) && value.kind === "takosumi.local-mutation-claim@v1") return "legacy";
  const durable = await readDurable(paths.claim);
  if (!isPreparationClaim(durable, runId) || durable.processInstanceId !== LOCAL_PROCESS_INSTANCE_ID) return "indeterminate";
  return (await currentPreparationOwner(paths.claim, durable)) ?? "indeterminate";
}

/** Caller holds the same-run gate through the entire mutating handler. */
export async function authorizeLocalMutationPreparation(
  runId: string,
  attemptId: string | null,
  epochText: string | null,
): Promise<"legacy" | "allowed" | "indeterminate"> {
  const owner = await inspectLocalMutationPreparation(runId);
  if (owner === "absent" || owner === "legacy") return "legacy";
  if (owner === "indeterminate" || !validAttemptId(attemptId) ||
    epochText !== String(owner.epoch) ||
    owner.attemptDigest !== await digestBytes(new TextEncoder().encode(attemptId))) return "indeterminate";
  const paths = await recordPaths(runId);
  if (await occupied(`${paths.claim}.dispatched`) ||
    !(await preparationReady(paths.claim, owner))) return "indeterminate";
  return "allowed";
}

/** Persist dispatch before any OpenTofu preparation or provider invocation. */
export async function consumeLocalMutationPreparation(
  runId: string,
  action: MutationAction,
  request: unknown,
  restoredProviderLockDigest: string | undefined,
  attemptId: string | null,
  epochText: string | null,
  syncFault?: LocalMutationSyncFault,
): Promise<boolean> {
  if ((await authorizeLocalMutationPreparation(runId, attemptId, epochText)) !== "allowed") return false;
  const paths = await recordPaths(runId);
  const value = await readDurable(paths.claim, syncFault);
  if (!isPreparationClaim(value, runId) || value.action !== action ||
    value.restoredProviderLockDigest !== restoredProviderLockDigest ||
    value.requestDigest !== await mutationRequestDigest(runId, action, request, restoredProviderLockDigest)) return false;
  const owner = await currentPreparationOwner(paths.claim, value);
  if (!owner || owner.epoch !== Number(epochText)) return false;
  return await createExclusive(`${paths.claim}.dispatched`, {
    kind: "takosumi.local-mutation-dispatched@v2",
    runId, action, requestDigest: value.requestDigest,
    processInstanceId: LOCAL_PROCESS_INSTANCE_ID,
    attemptDigest: owner.attemptDigest,
    epoch: owner.epoch,
  }, syncFault);
}

export async function inspectLocalMutationPreparationCompletion(
  runId: string,
  action: MutationAction,
  requestDigest: string,
  restoredProviderLockDigest?: string,
): Promise<"not-v2" | "preparing" | "indeterminate" | PreparationCompletion> {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(runId) || !DIGEST_PATTERN.test(requestDigest))
    return "indeterminate";
  if (!(await ensureCustodyDirectory(false))) return "not-v2";
  const paths = await recordPaths(runId);
  const initial = await readBounded(paths.claim);
  if (!isRecord(initial) || initial.kind !== "takosumi.local-mutation-preparation@v2")
    return "not-v2";
  const value = await readDurable(paths.claim);
  if (!isPreparationClaim(value, runId) || value.action !== action ||
    value.requestDigest !== requestDigest ||
    value.restoredProviderLockDigest !== restoredProviderLockDigest ||
    value.processInstanceId !== LOCAL_PROCESS_INSTANCE_ID) return "indeterminate";
  const owner = await currentPreparationOwner(paths.claim, value);
  if (!owner || !(await preparationReady(paths.claim, owner))) return "indeterminate";
  const dispatchedPath = `${paths.claim}.dispatched`;
  if (await occupied(dispatchedPath)) {
    const dispatched = await readDurable(dispatchedPath);
    if (!isRecord(dispatched) ||
      dispatched.kind !== "takosumi.local-mutation-dispatched@v2" ||
      dispatched.runId !== runId || dispatched.action !== action ||
      dispatched.requestDigest !== requestDigest ||
      dispatched.processInstanceId !== LOCAL_PROCESS_INSTANCE_ID ||
      dispatched.attemptDigest !== owner.attemptDigest ||
      dispatched.epoch !== owner.epoch) return "indeterminate";
    const completion = await readDurable(paths.completion, undefined, true);
    if (!isRecord(completion) ||
      completion.kind !== "takosumi.local-mutation-completion@v2" ||
      completion.runId !== runId || completion.action !== action ||
      completion.requestDigest !== requestDigest ||
      completion.restoredProviderLockDigest !== restoredProviderLockDigest ||
      completion.processInstanceId !== LOCAL_PROCESS_INSTANCE_ID ||
      completion.attemptDigest !== owner.attemptDigest ||
      completion.epoch !== owner.epoch ||
      (completion.outcome !== "provider_failed" && completion.outcome !== "other" && completion.outcome !== "succeeded") ||
      (completion.stateDigest !== undefined &&
        (typeof completion.stateDigest !== "string" || !DIGEST_PATTERN.test(completion.stateDigest))) ||
      (completion.outcome === "succeeded" &&
        (typeof completion.stateDigest !== "string" || !DIGEST_PATTERN.test(completion.stateDigest) ||
          typeof completion.resultDigest !== "string" || !DIGEST_PATTERN.test(completion.resultDigest) ||
          typeof completion.outputDigest !== "string" || !DIGEST_PATTERN.test(completion.outputDigest))) ||
      (completion.outcome !== "succeeded" &&
        (completion.resultDigest !== undefined || completion.outputDigest !== undefined)) ||
      (completion.errorCode !== undefined &&
        (typeof completion.errorCode !== "string" || !/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u.test(completion.errorCode))) ||
      (completion.providerInstallation !== undefined && !Array.isArray(completion.providerInstallation)))
      return "indeterminate";
    return completion as unknown as PreparationCompletion;
  }
  return "preparing";
}

/** Claim before the first possible tofu apply, or return a proven old outcome. */
export async function claimLocalMutation(
  runId: string,
  action: MutationAction,
  request: unknown,
  restoredProviderLockDigest?: string,
  reservationDigest?: string,
): Promise<{
  readonly status: "claimed" | "completed" | "indeterminate";
  readonly completion?: Completion;
}> {
  if (!LOCAL_MUTATION_RUN_ID_PATTERN.test(runId))
    return { status: "indeterminate" };
  const requestDigest = await mutationRequestDigest(
    runId,
    action,
    request,
    restoredProviderLockDigest,
  );
  const claim: Claim = {
    kind: "takosumi.local-mutation-claim@v1",
    runId,
    action,
    requestDigest,
    ...(restoredProviderLockDigest ? { restoredProviderLockDigest } : {}),
    ...(reservationDigest ? { reservationDigest } : {}),
  };
  await ensureCustodyDirectory(true);
  const paths = await recordPaths(runId);
  if (await createExclusive(paths.claim, claim)) return { status: "claimed" };
  if (!matchesClaim(await readBounded(paths.claim), claim))
    return { status: "indeterminate" };
  const completion = await readLocalMutationCompletion(
    runId,
    action,
    requestDigest,
    restoredProviderLockDigest,
  );
  return completion
    ? { status: "completed", completion }
    : { status: "indeterminate" };
}

/** The adapter reserves before any workspace mutation. A lost reservation reply
 * deliberately leaves the Run indeterminate rather than allowing a second prep. */
export async function reserveLocalMutation(
  runId: string,
  action: MutationAction,
  request: unknown,
  restoredProviderLockDigest?: string,
): Promise<string | undefined> {
  const token = crypto.randomUUID();
  const reservationDigest = await digestBytes(new TextEncoder().encode(token));
  const claimed = await claimLocalMutation(
    runId,
    action,
    request,
    restoredProviderLockDigest,
    reservationDigest,
  );
  return claimed.status === "claimed" ? token : undefined;
}

/** One POST may consume an exact reservation; a duplicate can never execute. */
export async function consumeLocalMutationReservation(
  runId: string,
  action: MutationAction,
  request: unknown,
  restoredProviderLockDigest: string | undefined,
  token: string,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/u.test(token)) return false;
  const requestDigest = await mutationRequestDigest(
    runId,
    action,
    request,
    restoredProviderLockDigest,
  );
  const reservationDigest = await digestBytes(new TextEncoder().encode(token));
  const claim: Claim = {
    kind: "takosumi.local-mutation-claim@v1",
    runId,
    action,
    requestDigest,
    ...(restoredProviderLockDigest ? { restoredProviderLockDigest } : {}),
    reservationDigest,
  };
  const paths = await recordPaths(runId);
  if (!matchesClaim(await readBounded(paths.claim), claim)) return false;
  return await createExclusive(`${paths.claim}.dispatched`, claim);
}

export async function readLocalMutationCompletion(
  runId: string,
  action: MutationAction,
  requestDigest: string,
  restoredProviderLockDigest?: string,
): Promise<Completion | undefined> {
  if (
    !/^[A-Za-z0-9_-]{1,128}$/u.test(runId) ||
    !DIGEST_PATTERN.test(requestDigest)
  )
    return undefined;
  if (!(await ensureCustodyDirectory(false))) return undefined;
  const claim: Claim = {
    kind: "takosumi.local-mutation-claim@v1",
    runId,
    action,
    requestDigest,
    ...(restoredProviderLockDigest ? { restoredProviderLockDigest } : {}),
  };
  const paths = await recordPaths(runId);
  const existing = await readBounded(paths.claim);
  if (!matchesClaim(existing, claim)) return undefined;
  const record = await readBounded(paths.completion, true);
  if (
    isRecord(existing) &&
    typeof existing.reservationDigest === "string" &&
    !matchesClaim(record, {
      ...claim,
      reservationDigest: existing.reservationDigest,
    })
  )
    return undefined;
  if (
    !matchesClaim(record, claim) ||
    !isRecord(record) ||
    (record.outcome !== "provider_failed" && record.outcome !== "other") ||
    (record.stateDigest !== undefined &&
      (typeof record.stateDigest !== "string" ||
        !DIGEST_PATTERN.test(record.stateDigest))) ||
    (record.errorCode !== undefined &&
      (typeof record.errorCode !== "string" ||
        !/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u.test(record.errorCode))) ||
    (record.providerInstallation !== undefined &&
      !Array.isArray(record.providerInstallation))
  )
    return undefined;
  return record as unknown as Completion;
}

/** Distinguish a first dispatch from an existing but unprovable dispatch. */
export async function inspectLocalMutation(
  runId: string,
  action: MutationAction,
  requestDigest: string,
  restoredProviderLockDigest?: string,
): Promise<"absent" | "indeterminate" | Completion> {
  if (
    !/^[A-Za-z0-9_-]{1,128}$/u.test(runId) ||
    !DIGEST_PATTERN.test(requestDigest)
  )
    return "indeterminate";
  if (!(await ensureCustodyDirectory(false))) return "absent";
  const paths = await recordPaths(runId);
  const existing = await readBounded(paths.claim);
  if (existing === undefined) {
    try {
      await lstat(paths.claim);
      return "indeterminate";
    } catch (error) {
      if (isErrno(error, "ENOENT")) return "absent";
      throw error;
    }
  }
  const claim: Claim = {
    kind: "takosumi.local-mutation-claim@v1",
    runId,
    action,
    requestDigest,
    ...(restoredProviderLockDigest ? { restoredProviderLockDigest } : {}),
  };
  if (!matchesClaim(existing, claim)) return "indeterminate";
  return (
    (await readLocalMutationCompletion(
      runId,
      action,
      requestDigest,
      restoredProviderLockDigest,
    )) ?? "indeterminate"
  );
}

/** Persist only typed, non-secret outcome metadata and a digest of runner state. */
export async function completeLocalMutation(
  runId: string,
  action: MutationAction,
  request: unknown,
  result: Record<string, unknown>,
  restoredProviderLockDigest?: string,
): Promise<Completion | PreparationCompletion> {
  const requestDigest = await mutationRequestDigest(
    runId,
    action,
    request,
    restoredProviderLockDigest,
  );
  let claim: Claim | Omit<PreparationCompletion, "outcome"> = {
    kind: "takosumi.local-mutation-claim@v1",
    runId,
    action,
    requestDigest,
    ...(restoredProviderLockDigest ? { restoredProviderLockDigest } : {}),
  };
  const paths = await recordPaths(runId);
  const existing = await readBounded(paths.claim);
  const durableExisting = isRecord(existing) &&
      existing.kind === "takosumi.local-mutation-preparation@v2"
    ? await readDurable(paths.claim)
    : undefined;
  if (matchesClaim(existing, claim)) {
    if (isRecord(existing) && typeof existing.reservationDigest === "string") {
      claim = { ...claim, reservationDigest: existing.reservationDigest };
    }
  } else if (isPreparationClaim(durableExisting, runId) &&
    durableExisting.action === action && durableExisting.requestDigest === requestDigest &&
    durableExisting.restoredProviderLockDigest === restoredProviderLockDigest &&
    durableExisting.processInstanceId === LOCAL_PROCESS_INSTANCE_ID) {
    const owner = await currentPreparationOwner(paths.claim, durableExisting);
    const dispatched = await readDurable(`${paths.claim}.dispatched`);
    if (!owner || !isRecord(dispatched) ||
      dispatched.kind !== "takosumi.local-mutation-dispatched@v2" ||
      dispatched.runId !== runId || dispatched.action !== action ||
      dispatched.requestDigest !== requestDigest ||
      dispatched.processInstanceId !== LOCAL_PROCESS_INSTANCE_ID ||
      dispatched.attemptDigest !== owner.attemptDigest ||
      dispatched.epoch !== owner.epoch) throw new Error("local mutation dispatch mismatch");
    claim = {
      kind: "takosumi.local-mutation-completion@v2",
      runId, action, requestDigest,
      ...(restoredProviderLockDigest ? { restoredProviderLockDigest } : {}),
      processInstanceId: LOCAL_PROCESS_INSTANCE_ID,
      attemptDigest: owner.attemptDigest,
      epoch: owner.epoch,
    };
  } else {
    throw new Error("local mutation claim mismatch");
  }
  const failure =
    isRecord(result.providerExecutionFailure) &&
    result.providerExecutionFailure.kind === "provider_execution_failed";
  const successfulV2 = claim.kind === "takosumi.local-mutation-completion@v2" &&
    !failure && result.status === "succeeded" && result.exitCode === 0;
  let stateDigest: string | undefined;
  if (failure || successfulV2) {
    try {
      const moduleDir = await readModuleDir(workspaceForRun(runId));
      stateDigest = await digestBytes(
        new Uint8Array(await readFile(join(moduleDir, "terraform.tfstate"))),
      );
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
    }
  }
  const materialized = successfulV2 && stateDigest
    ? materializeSuccessfulResult(result)
    : undefined;
  const projection = materialized?.projection;
  const resultBytes = materialized?.resultBytes;
  const resultDigest = resultBytes ? await digestBytes(resultBytes) : undefined;
  const outputDigest = projection
    ? await digestBytes(new TextEncoder().encode(JSON.stringify(projection.outputs ?? {})))
    : undefined;
  const errorCode =
    typeof result.errorCode === "string" &&
    /^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u.test(result.errorCode)
      ? result.errorCode
      : undefined;
  const providerInstallation = Array.isArray(result.providerInstallation)
    ? result.providerInstallation
        .filter(isRecord)
        .map((row) =>
          Object.fromEntries(
            [
              "provider",
              "mirrored",
              "installationMethod",
              "attested",
              "attestationMethod",
              "cliConfigDigest",
              "installedDigest",
            ]
              .filter(
                (key) =>
                  typeof row[key] === "string" || typeof row[key] === "boolean",
              )
              .map((key) => [key, row[key]]),
          ),
        )
    : undefined;
  const completion = {
    ...claim,
    outcome: failure ? "provider_failed" : projection ? "succeeded" : "other",
    ...(stateDigest ? { stateDigest } : {}),
    ...(resultDigest ? { resultDigest } : {}),
    ...(outputDigest ? { outputDigest } : {}),
    ...(errorCode && !projection ? { errorCode } : {}),
    ...(providerInstallation && !projection ? { providerInstallation } : {}),
  } as Completion | PreparationCompletion;
  const temporary = `${paths.completion}.${crypto.randomUUID()}.tmp`;
  if (!(await createExclusive(temporary, completion)))
    throw new Error("local mutation completion temporary conflict");
  try {
    try {
      await link(temporary, paths.completion);
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
      const prior = await readBounded(paths.completion, true);
      if (!prior || JSON.stringify(prior) !== JSON.stringify(completion))
        throw new Error("local mutation completion conflict");
    }
    const directory = await open(
      custodyDirectory(),
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await unlink(temporary).catch(() => {});
    const directory = await open(
      custodyDirectory(),
      fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  if (completion.kind === "takosumi.local-mutation-completion@v2" &&
    completion.outcome === "succeeded" && resultBytes) {
    cacheSuccessfulResult(runId, { completion, resultBytes });
  }
  return completion;
}

/** Success is adoptable only by the current same-process, same-attempt caller. */
export async function localMutationSuccessReadbackResponse(
  completion: PreparationCompletion,
  attemptId: string | null,
  epochText: string | null,
): Promise<Response> {
  const indeterminate = () => Response.json(
    { errorCode: "runner_mutation_indeterminate", retryable: false },
    { status: 409 },
  );
  if (completion.outcome !== "succeeded" || !validAttemptId(attemptId) ||
    epochText !== String(completion.epoch) ||
    completion.attemptDigest !== await digestBytes(new TextEncoder().encode(attemptId)))
    return indeterminate();
  const cached = readCachedSuccessfulResult(completion.runId);
  if (!cached || JSON.stringify(cached.completion) !== JSON.stringify(completion) ||
    !completion.resultDigest || !completion.outputDigest || !completion.stateDigest ||
    await digestBytes(cached.resultBytes) !== completion.resultDigest)
    return indeterminate();
  try {
    const result = JSON.parse(new TextDecoder().decode(cached.resultBytes)) as unknown;
    if (!isRecord(result) || result.runId !== completion.runId ||
      result.action !== completion.action || result.status !== "succeeded" ||
      result.exitCode !== 0 ||
      await digestBytes(new TextEncoder().encode(JSON.stringify(result.outputs ?? {}))) !== completion.outputDigest)
      return indeterminate();
    const moduleDir = await readModuleDir(workspaceForRun(completion.runId));
    const stateBytes = new Uint8Array(await readFile(join(moduleDir, "terraform.tfstate")));
    if (await digestBytes(stateBytes) !== completion.stateDigest)
      return indeterminate();
    return Response.json({
      kind: "takosumi.local-mutation-success-readback@v2",
      result,
      resultDigest: completion.resultDigest,
      stateDigest: completion.stateDigest,
      outputDigest: completion.outputDigest,
    });
  } catch {
    return indeterminate();
  }
}

export function localMutationCompletionResponse(
  completion: Completion | PreparationCompletion,
): Response {
  if (completion.outcome !== "provider_failed") {
    return Response.json(
      { errorCode: "runner_mutation_indeterminate", retryable: false },
      { status: 409 },
    );
  }
  return Response.json(
    {
      status: "failed",
      exitCode: 1,
      providerExecutionFailure: { kind: "provider_execution_failed" },
      ...(completion.errorCode ? { errorCode: completion.errorCode } : {}),
      ...(completion.stateDigest
        ? { stateDigest: completion.stateDigest }
        : {}),
      ...(completion.providerInstallation
        ? { providerInstallation: completion.providerInstallation }
        : {}),
    },
    { status: 500 },
  );
}
