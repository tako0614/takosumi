import { createEffect, createMemo, createResource, createSignal } from "solid-js";
import {
  type CommercialBillingTransaction,
  loadCommercialBillingTransactions,
} from "../../lib/commercial-billing.ts";

const TRANSACTION_PAGE_LIMIT = 20;

/** Keeps the lazy statement read and its cursor under the billing panel's owner. */
export function createCommercialBillingTransactions(
  readScope: () => { readonly basePath: `/${string}`; readonly workspaceId: string },
) {
  const [opened, setOpened] = createSignal(false);
  const [page, { refetch }] = createResource(
    () => opened() ? readScope() : undefined,
    ({ basePath, workspaceId }) =>
      loadCommercialBillingTransactions({ basePath, workspaceId, limit: TRANSACTION_PAGE_LIMIT }),
  );
  const [items, setItems] = createSignal<readonly CommercialBillingTransaction[]>([]);
  const [nextCursor, setNextCursor] = createSignal<string>();
  const [error, setError] = createSignal<unknown>();
  const [loadingMore, setLoadingMore] = createSignal(false);

  const pageValue = createMemo(() => {
    if (page.error) return undefined;
    return page();
  });
  createEffect(() => {
    const pageError = page.error;
    const current = pageValue();
    if (pageError) {
      setError(pageError);
      return;
    }
    if (current) {
      setItems(current.items);
      setNextCursor(current.nextCursor);
      setError(undefined);
    }
  });

  async function loadMore() {
    const cursor = nextCursor();
    if (!cursor || loadingMore()) return;
    setLoadingMore(true);
    setError(undefined);
    try {
      const { basePath, workspaceId } = readScope();
      const continuation = await loadCommercialBillingTransactions({
        basePath,
        workspaceId,
        limit: TRANSACTION_PAGE_LIMIT,
        cursor,
      });
      setItems((current) => [...current, ...continuation.items]);
      setNextCursor(continuation.nextCursor);
    } catch (failure) {
      setError(failure);
    } finally {
      setLoadingMore(false);
    }
  }

  return {
    open() {
      setOpened(true);
    },
    opened,
    items,
    error,
    loading: () => page.loading,
    canLoadMore: () => Boolean(nextCursor()) && !page.loading && !error(),
    loadingMore,
    loadMore,
    retry: () => refetch(),
  };
}
