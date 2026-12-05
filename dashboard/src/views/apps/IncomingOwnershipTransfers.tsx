import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Button, Toast } from "../../components/ui/index.ts";
import { settledValue } from "../../lib/app-page.ts";
import { acceptAppOwnershipTransfer, listIncomingOwnershipTransfers } from "../../lib/control-api.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../account/lib/session.ts";

/** Recipients can discover and accept a transfer without already being a member. */
export default function IncomingOwnershipTransfers(props: { readonly onChanged: () => Promise<unknown>; readonly appNames?: ReadonlyMap<string, string> }) {
  const controller = new AbortController();
  const sessionIsCurrent = currentSessionCheck();
  const isCurrent = () => !controller.signal.aborted && sessionIsCurrent();
  const owner = { signal: controller.signal, isCurrent };
  onCleanup(() => controller.abort());
  const [transfers, { refetch }] = createResource(() => listIncomingOwnershipTransfers(owner));
  // Solid's latest accessor can suspend until the first response. Ownership
  // notices should never hold back the app list.
  const incoming = () => settledValue(transfers);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const { confirm } = useConfirmDialog();
  return <>
    <Show when={transfers.error || error()}>
      <Toast tone="error">{error() ?? friendlyError(transfers.error, t).message}
        <Button variant="secondary" onClick={() => void refetch()}>{t("common.retry")}</Button>
      </Toast>
    </Show>
    <Show when={(incoming()?.length ?? 0) > 0}>
      <section aria-label={t("app.sharing.incomingApp")}>
        <h2>{t("app.sharing.incomingApp")}</h2>
        <For each={incoming()}>{(transfer) => <div class="acct-row tg-card">
          <p>{t("app.sharing.incoming")}</p>
          <p>{props.appNames?.get(transfer.capsuleId) ?? transfer.capsuleId}</p>
          <Button variant="secondary" disabled={busy()} onClick={async () => {
            if (busy() || !isCurrent() || !await confirm({ title: t("app.sharing.acceptTransfer"), message: `${props.appNames?.get(transfer.capsuleId) ?? transfer.capsuleId}: ${t("app.sharing.acceptConfirm")}`,
              confirmText: t("app.sharing.acceptTransfer"), cancelText: t("common.cancel"), danger: true, signal: owner.signal }) || !isCurrent()) return;
            setBusy(true); setError(undefined);
            try {
              await acceptAppOwnershipTransfer(transfer.transferId, owner);
              if (!isCurrent()) return;
              await refetch();
              if (isCurrent()) await props.onChanged();
            } catch (cause) {
              if (isCurrent()) setError(friendlyError(cause, t).message);
            } finally {
              if (isCurrent()) setBusy(false);
            }
          }}>{t("app.sharing.acceptTransfer")}</Button>
        </div>}</For>
      </section>
    </Show>
  </>;
}
