import {
  D1AccountsStore,
  resolveD1AccountsSchemaMode,
  runRefreshChainRetention,
  type RefreshChainRetentionRunResult,
} from "@takosjp/takosumi-accounts-service";
import {
  advanceD1RefreshRetentionCheckpoint,
  readD1RefreshRetentionCheckpoint,
} from "../../accounts/service/src/refresh-chain-retention-d1.ts";
import type { CloudflareWorkerEnv as AccountsCloudflareWorkerEnv } from "../accounts-cloudflare/src/handler.ts";

type AccountsRetentionEnvironment = Pick<
  AccountsCloudflareWorkerEnv,
  "TAKOSUMI_ACCOUNTS_DB" | "TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE"
>;

function createScheduledRetentionStore(env: AccountsRetentionEnvironment) {
  const schemaMode = resolveD1AccountsSchemaMode(env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE);
  const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, { schemaMode });
  return { schemaMode, store };
}

/** A bounded passkey slice independent of refresh-chain retention failures. */
export async function runScheduledAccountsPasskeyChallengeRetention(
  env: AccountsRetentionEnvironment,
): Promise<{ scanned: number; deleted: number; failures: number }> {
  const { schemaMode, store } = createScheduledRetentionStore(env);
  try {
    if (schemaMode !== "predeployed") await store.initialize();
    const result = await store.prunePasskeyChallenges({ now: Date.now() });
    return { ...result, failures: 0 };
  } catch (error) {
    console.warn(JSON.stringify({ event: "passkey_challenge_retention_failed",
      errorName: error instanceof Error ? error.name : "unknown" }));
    return { scanned: 0, deleted: 0, failures: 1 };
  }
}

/** Reclaim only expired credential-setup attempts, on the existing cron cadence. */
export async function runScheduledAccountsConnectionOAuthAttemptRetention(
  env: AccountsRetentionEnvironment,
): Promise<{ scanned: number | null; deleted: number | null; failures: 0 | 1 }> {
  const { schemaMode, store } = createScheduledRetentionStore(env);
  try {
    if (schemaMode !== "predeployed") await store.initialize();
    const result = await store.pruneConnectionOAuthAttempts({ now: Date.now() });
    return { ...result, failures: 0 };
  } catch (error) {
    // Counts are unknown after an acknowledgement failure; never restore rows.
    console.warn(JSON.stringify({ event: "connection_oauth_attempt_retention_failed",
      errorName: error instanceof Error ? error.name : "unknown" }));
    return { scanned: null, deleted: null, failures: 1 };
  }
}

export interface ScheduledAccountsRefreshChainRetentionResult extends RefreshChainRetentionRunResult {
  readonly failures: number;
}

/**
 * One failure-isolated, bounded Accounts retention slice per platform cron.
 * Production/predeployed mode never performs request-time DDL; bootstrap mode
 * initializes the local/self-host document tables before the first sweep.
 */
export async function runScheduledAccountsRefreshChainRetention(
  env: AccountsRetentionEnvironment,
): Promise<ScheduledAccountsRefreshChainRetentionResult> {
  const { schemaMode, store } = createScheduledRetentionStore(env);
  try {
    if (schemaMode !== "predeployed") {
      await store.initialize();
    }
    const checkpoint = await readD1RefreshRetentionCheckpoint(env.TAKOSUMI_ACCOUNTS_DB);
    const result = await runRefreshChainRetention(store, {
      maxRows: 100,
      pageSize: 25,
      ...(checkpoint.cursor ? { cursor: checkpoint.cursor } : {}),
    });
    await advanceD1RefreshRetentionCheckpoint(
      env.TAKOSUMI_ACCOUNTS_DB,
      checkpoint,
      result.done ? undefined : result.cursor,
    );
    console.log(
      JSON.stringify({
        event: "accounts_refresh_chain_retention",
        scanned: result.scanned,
        deleted:
          result.chainLinks +
          result.chainAccessTokens +
          result.revokedRoots +
          result.consumedCodes +
          result.authCodeTokenLinks,
        done: result.done,
      }),
    );
    return { ...result, failures: 0 };
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "accounts_refresh_chain_retention_failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return {
      chainLinks: 0,
      chainAccessTokens: 0,
      revokedRoots: 0,
      consumedCodes: 0,
      authCodeTokenLinks: 0,
      scanned: 0,
      pages: 0,
      done: false,
      failures: 1,
    };
  }
}
