import { createEffect, createSignal, For, on, onCleanup, Show } from "solid-js";
import type { CapsuleAppLink, CapsuleAppView } from "takosumi-contract";
import AppFace from "../../components/AppFace.tsx";
import { Button, Select, Spinner } from "../../components/ui/index.ts";
import { locale, t, type MessageKey } from "../../i18n/index.ts";
import { appPageHref } from "../../lib/app-links.ts";
import { decideInterfaceLink, getInterfaceLinkCandidates, revokeInterfaceLink, setInterfaceLink, type InterfaceLinkCandidate } from "../../lib/control-api.ts";
import { useConfirmDialog, type ConfirmDialogOptions } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { interfacePermissionList } from "../../lib/interface-labels.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { AppSection } from "./app-ui.tsx";

const STATE_LABELS: Record<CapsuleAppLink["state"], MessageKey> = {
  unset: "app.links.unset", pending_approval: "app.links.pending_approval",
  active: "app.links.active", declined: "app.links.declined", revoked: "app.links.revoked",
};
const HEALTH_LABELS: Record<Exclude<CapsuleAppLink["health"], "ok">, MessageKey> = {
  reapproval_required: "app.links.reapproval_required",
  provider_not_ready: "app.links.provider_not_ready",
  provider_uninstall_scheduled: "app.links.provider_uninstall_scheduled",
  provider_removed: "app.links.provider_removed",
};

type LinkRequestScope = { readonly isCurrent: () => boolean };
type LinkWriteScope = LinkRequestScope & { readonly beforeDispatch: () => void };

/** Links are the server's pinned relationships, including requirements left for later. */
export default function AppLinkedSection(props: {
  readonly app: CapsuleAppView;
  readonly active: boolean;
  readonly isAppCurrent: () => boolean;
  readonly onChanged: (scope: LinkRequestScope) => Promise<unknown> | void;
}) {
  const { confirm } = useConfirmDialog();
  const owner = new AbortController();
  let pane = new AbortController();
  onCleanup(() => { pane.abort(); owner.abort(); });
  const requestScopes = () => {
    const sessionIsCurrent = currentSessionCheck();
    const signal = pane.signal;
    const app = { isCurrent: () => !owner.signal.aborted && sessionIsCurrent() && props.isAppCurrent() };
    return { app, signal, visible: { isCurrent: () => props.active && !signal.aborted && app.isCurrent() } };
  };
  const [editing, setEditing] = createSignal<string>();
  const [candidates, setCandidates] = createSignal<readonly InterfaceLinkCandidate[]>([]);
  const [generation, setGeneration] = createSignal(0);
  const [choice, setChoice] = createSignal("");
  const [loading, setLoading] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string>();
  createEffect(on(() => props.active, (active) => {
    if (active) {
      pane = new AbortController();
      return;
    }
    pane.abort();
    setEditing(undefined);
    setLoading(false);
    setError(undefined);
  }, { defer: true }));
  const rowKey = (row: CapsuleAppLink) => `${row.consumerCapsuleId}:${row.requirementKey}`;
  const name = (row: CapsuleAppLink) => row.otherApp?.displayName?.[locale()] || row.otherApp?.name || row.requirementKey;
  const accessibleName = (row: CapsuleAppLink, incoming: boolean, index: number) =>
    `${row.otherApp ? name(row) : t("app.links.title")} · ${t(incoming ? "app.links.usedBy" : "app.links.uses")} ${index + 1}`;
  const startChoosing = async (row: CapsuleAppLink) => {
    if (busy() || loading()) return;
    const { visible, signal } = requestScopes();
    if (!visible.isCurrent()) return;
    setEditing(rowKey(row));
    setCandidates([]);
    setChoice("");
    setError(undefined);
    setLoading(true);
    try {
      const result = await getInterfaceLinkCandidates(row.consumerCapsuleId, row.requirementKey, visible);
      if (!visible.isCurrent()) return;
      setCandidates(result.candidates);
      setGeneration(result.generation);
      setChoice(result.candidates.some((candidate) => candidate.interfaceId === row.providerInterfaceId)
        ? row.providerInterfaceId! : result.candidates.length === 1 ? result.candidates[0]!.interfaceId : "");
    } catch (cause) {
      if (visible.isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  };
  const changeLink = async (
    submit: (scope: LinkWriteScope) => Promise<unknown>,
    confirmation?: ConfirmDialogOptions,
  ) => {
    if (busy()) return;
    const { app, visible, signal } = requestScopes();
    if (!visible.isCurrent()) return;
    setBusy(true);
    try {
      if (confirmation && !await confirm({ ...confirmation, signal })) return;
      if (!visible.isCurrent()) return;
      setError(undefined);
      let dispatched = false;
      try {
        await submit({ ...visible, beforeDispatch: () => { dispatched = true; } });
      } catch (cause) {
        if (visible.isCurrent()) setError(friendlyError(cause, t).message);
      }
      if (visible.isCurrent()) setEditing(undefined);
      // A sent change can affect the same app after the links pane closes.
      if (dispatched && app.isCurrent()) {
        try {
          await props.onChanged(app);
        } catch {
          if (visible.isCurrent()) setError(t("app.links.unreadable"));
        }
      }
    } finally {
      if (!owner.signal.aborted) setBusy(false);
    }
  };
  const save = (row: CapsuleAppLink) => {
    const interfaceId = choice();
    if (loading() || !interfaceId) return;
    const input = { interfaceId, expectedGeneration: generation() };
    return changeLink((scope) => setInterfaceLink(row.consumerCapsuleId, row.requirementKey, input, scope));
  };
  const revoke = (row: CapsuleAppLink) =>
    changeLink((scope) => revokeInterfaceLink(row.consumerCapsuleId, row.requirementKey, row.generation, scope), {
      title: t("app.links.revokeTitle"),
      message: props.app.capsuleId === row.consumerCapsuleId
        ? t("app.links.revokeHint")
        : t("app.links.revokeProviderHint", { name: name(row) }),
      confirmText: t("app.links.revoke"), cancelText: t("common.cancel"), danger: true,
    });
  // The provider's consent. This page is the provider app: a pending usedBy
  // row is decided here by link id and the generation the page read.
  const decide = (row: CapsuleAppLink, decision: "approve" | "decline") => {
    const linkId = row.linkId;
    if (!linkId) return;
    const providerCapsuleId = props.app.capsuleId;
    const permissions = interfacePermissionList(row.permissions);
    return changeLink((scope) => decideInterfaceLink(providerCapsuleId, linkId, decision, row.generation, scope), decision === "approve"
      ? {
          title: t("app.links.approveTitle"),
          message: t("app.links.approveHint", { name: name(row), permissions }),
          confirmText: t("app.links.approve"), cancelText: t("common.cancel"),
        }
      : {
          title: t("app.links.declineTitle"),
          message: t("app.links.declineHint", { name: name(row) }),
          confirmText: t("app.links.decline"), cancelText: t("common.cancel"), danger: true,
        });
  };
  const stateText = (row: CapsuleAppLink, incoming: boolean) =>
    !incoming && row.state === "pending_approval" && row.otherApp
      ? t("app.links.waitingFor", { name: name(row) })
      : t(STATE_LABELS[row.state]);
  const rows = (values: readonly CapsuleAppLink[], incoming: boolean) => (
    <ul class="ap-list">
      <For each={values}>{(row, index) => (
        <li class="ap-list-row" data-testid={incoming ? "app-link-used-by" : "app-link-use"} data-requirement={row.requirementKey}>
          <AppFace name={name(row)} iconUrl={row.otherApp?.iconUrl} class="ap-linked-face" />
          <div class="ap-list-main">
            <Show when={row.otherApp} fallback={<strong>{row.requirementKey}</strong>}>
              {(app) => <a href={appPageHref(app().capsuleId)}>{name(row)}</a>}
            </Show>
            <span class="ap-detail">{row.interfaceType} · {row.interfaceVersion}</span>
            <Show when={row.permissions.length > 0}><span class="ap-detail">{t("app.links.permissions", { permissions: interfacePermissionList(row.permissions) })}</span></Show>
            <span data-testid="app-link-state">{stateText(row, incoming)}</span>
            <Show when={row.state === "active" && row.health !== "ok"}>
              <p class="wa-error">{t(HEALTH_LABELS[row.health as Exclude<typeof row.health, "ok">])}</p>
            </Show>
          </div>
          <Show when={incoming && row.state === "pending_approval" && row.canApprove === true && row.linkId}>
            <div class="ap-row-actions" data-testid="app-link-request-actions">
              <Button type="button" variant="primary" aria-label={t("app.links.approveNamed", { name: accessibleName(row, true, index()), permissions: interfacePermissionList(row.permissions) })} disabled={busy()} onClick={() => void decide(row, "approve")}>{t("app.links.approve")}</Button>
              <Button type="button" variant="ghost" aria-label={t("app.links.declineNamed", { name: accessibleName(row, true, index()) })} disabled={busy()} onClick={() => void decide(row, "decline")}>{t("app.links.decline")}</Button>
            </div>
          </Show>
          <Show when={row.canManage && !(incoming && row.state === "pending_approval" && row.canApprove === true)}>
            <div class="ap-row-actions">
              <Show when={!incoming}>
                <Button type="button" variant="secondary" aria-label={t(row.state === "active" ? "app.links.changeNamed" : "app.links.chooseNamed", { name: accessibleName(row, false, index()) })} disabled={busy() || loading()} onClick={() => void startChoosing(row)}>
                  {t(row.state === "active" ? "app.links.change" : "app.links.choose")}
                </Button>
              </Show>
              <Show when={row.state === "active" || row.state === "pending_approval"}>
                <Button type="button" variant="ghost" aria-label={t("app.links.revokeNamed", { name: accessibleName(row, incoming, index()) })} disabled={busy()} onClick={() => void revoke(row)}>{t("app.links.revoke")}</Button>
              </Show>
            </div>
          </Show>
          <Show when={editing() === rowKey(row)}>
            <div class="ap-linked-choice" data-testid="app-link-choice">
              <Show when={!loading()} fallback={<Spinner size={18} />}>
                <Show when={candidates().length > 0} fallback={<p>{t("app.links.noCandidates")}</p>}>
                  <Select aria-label={t("app.links.selectNamed", { name: accessibleName(row, false, index()) })} value={choice()} disabled={busy()} onChange={(event) => setChoice(event.currentTarget.value)}>
                    <option value="" disabled>{t("installStore.interfaces.choose")}</option>
                    <For each={candidates()}>{(candidate) => <option value={candidate.interfaceId}>{candidate.providerCapsuleName} · {candidate.interfaceName}</option>}</For>
                  </Select>
                  <Button type="button" variant="primary" busy={busy()} disabled={!choice() || busy()} onClick={() => void save(row)}>{t("app.links.save")}</Button>
                </Show>
              </Show>
              <Button type="button" variant="ghost" disabled={busy()} onClick={() => setEditing(undefined)}>{t("common.cancel")}</Button>
            </div>
          </Show>
        </li>
      )}</For>
    </ul>
  );
  return (
    <AppSection id="links" title={t("app.links.title")} testId="app-linked">
      <Show when={!props.app.incomplete?.includes("links")} fallback={<p class="wa-error" role="status">{t("app.links.unreadable")}</p>}>
        <Show when={(props.app.links?.uses.length ?? 0) + (props.app.links?.usedBy.length ?? 0) > 0} fallback={<p class="ap-detail">{t("app.links.empty")}</p>}>
          <Show when={props.app.links?.uses.length}><h3>{t("app.links.uses")}</h3>{rows(props.app.links.uses, false)}</Show>
          <Show when={props.app.links?.usedBy.length}><h3>{t("app.links.usedBy")}</h3>{rows(props.app.links.usedBy, true)}</Show>
        </Show>
      </Show>
      <Show when={error()}>{(message) => <p class="wa-error" role="alert">{message()}</p>}</Show>
    </AppSection>
  );
}
