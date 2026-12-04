import {
  MAX_REFRESH_CHAIN_RETENTION_ROWS,
  type RefreshChainRetentionPageInput,
} from "./refresh-chain-retention.ts";

export function assertRefreshChainRetentionPageBounds(
  input: Pick<
    RefreshChainRetentionPageInput,
    "limit" | "chainBefore" | "consumedCodeBefore"
  >,
): void {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit <= 0 ||
    input.limit > MAX_REFRESH_CHAIN_RETENTION_ROWS
  ) {
    throw new TypeError(
      `refresh-chain retention limit must be between 1 and ${MAX_REFRESH_CHAIN_RETENTION_ROWS}`,
    );
  }
  if (
    !Number.isFinite(input.chainBefore) ||
    !Number.isFinite(input.consumedCodeBefore)
  ) {
    throw new TypeError("refresh-chain retention cutoffs must be finite");
  }
}
