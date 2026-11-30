import { InMemoryOpenTofuControlStore } from "../deploy-control/store.ts";
import { InMemoryAppOwnershipStore, type AppOwnershipStore } from "./store.ts";

/** Compatibility for direct composition with the in-memory control ledger. */
export function appOwnershipWithInMemoryFallback(dependencies: {
  readonly store: object;
  readonly appOwnership?: Pick<AppOwnershipStore, "getOwnership">;
}): Pick<AppOwnershipStore, "getOwnership"> | undefined {
  return dependencies.appOwnership ??
    (dependencies.store instanceof InMemoryOpenTofuControlStore
      ? new InMemoryAppOwnershipStore(dependencies.store)
      : undefined);
}
