import { expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { locale, setLocale, t } from "../../../../../dashboard/src/i18n/index.ts";
import { installRunNeedsFallbackRead } from "../../../../../dashboard/src/views/new/install-run-polling.ts";

const source = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/views/new/InstallExecution.tsx",
  ),
  "utf8",
);
const root = resolve(import.meta.dir, "../../../../../");
const noop = () => null;

// InstallExecution is a Solid TSX view. Mock its render-only dependencies so
// this test can exercise the exported read seam in Bun's server test runtime.
mock.module("react/jsx-dev-runtime", () => ({
  Fragment: noop,
  jsxDEV: () => null,
}));
mock.module("lucide-solid", () => ({
  AlertCircle: noop,
  ChevronDown: noop,
  CheckCircle2: noop,
  ExternalLink: noop,
  Loader2: noop,
  ShieldAlert: noop,
  X: noop,
  XCircle: noop,
}));
mock.module(resolve(root, "dashboard/src/components/ui/index.ts"), () => ({
  Badge: noop,
  Button: noop,
  Checkbox: noop,
  Spinner: noop,
}));

const { boundedRead, readInstallReadiness } = await import(
  resolve(root, "dashboard/src/views/new/InstallExecution.tsx")
);
const { installRunStatusTone } = await import(
  resolve(root, "dashboard/src/views/new/InstallExecution.tsx")
);
const { runFailureHint } = await import(
  resolve(root, "dashboard/src/lib/run-errors.ts")
);

test("successful Apply stays neutral until post-apply readiness is ready", () => {
  expect(installRunStatusTone("apply", "succeeded", undefined)).toBe("info");
  expect(installRunStatusTone("apply", "succeeded", "settling")).toBe("info");
  expect(installRunStatusTone("apply", "succeeded", "activation_pending")).toBe(
    "info",
  );
  expect(installRunStatusTone("apply", "succeeded", "activation_failed")).toBe(
    "danger",
  );
  expect(installRunStatusTone("apply", "succeeded", "ready")).toBe("ok");
  expect(installRunStatusTone("plan", "succeeded", undefined)).toBe("ok");
});

test("install failure hint localizes known codes and hides raw codes", () => {
  expect(runFailureHint("apply_failed")).not.toContain("apply_failed");
  expect(runFailureHint("extension_private_failure"))
    .not.toContain("extension_private_failure");
});

test("a resource precondition points to the app's setup and connections", () => {
  const previous = locale();
  const code = "opentofu_resource_precondition_failed";
  try {
    setLocale("en");
    expect(runFailureHint(code)).toContain("setup instructions, settings and connections");
    expect(runFailureHint(code)).not.toContain(code);
    setLocale("ja");
    expect(runFailureHint(code)).toContain("導入手順と設定・接続");
    expect(runFailureHint(code)).not.toContain(code);
  } finally {
    setLocale(previous);
  }
});

test("shared credential setting conflicts explain an explicit new removal review in both locales", () => {
  const previous = locale();
  try {
    setLocale("en");
    const english = runFailureHint("provider_credential_env_conflict");
    expect(english).toBe(t("runError.providerCredentialEnvConflict"));
    expect(english).toContain("same verified connection");
    expect(english).toContain("If providers differ");
    expect(english).toContain("review the change again");
    expect(english).not.toContain("provider_credential_env_conflict");
    setLocale("ja");
    const japanese = runFailureHint("provider_credential_env_conflict");
    expect(japanese).toBe(t("runError.providerCredentialEnvConflict"));
    expect(japanese).toContain("同じ確認済み接続");
    expect(japanese).toContain("プロバイダーが異なる場合");
    expect(japanese).not.toContain("provider_credential_env_conflict");
  } finally {
    setLocale(previous);
  }
});

test("waiting approval exposes technical run details before approval", () => {
  const waitingApproval = source.match(
    /<Show when=\{current\(\)\.status === "waiting_approval"\}>([\s\S]*?)<\/Show>/,
  )?.[1];

  expect(waitingApproval).toBeDefined();
  expect(waitingApproval).toContain("{runDetailsButton(current().id)}");
  const details = source.match(/const runDetailsButton = [\s\S]*?<\/Button>/u)?.[0];
  expect(details).toContain(
    "href={props.onOpenHeldRemovalDetails ? undefined : `/runs/${encodeURIComponent(runId)}`}",
  );
  expect(details).toContain('t("installStore.runDetails")');
  expect(waitingApproval).toContain('t("installStore.approve")');
});

test("readiness read failures stay retryable without swallowing auth or cancellation", () => {
  expect(source).toContain(
    "readers.listCapsuleActivity(capsuleId, 100, { signal: retry.signal })",
  );
  expect(source).not.toContain("listActivity(workspaceId, 100).catch(() => [])");
  expect(source).toContain('kind: "read-failed"');
  expect(source).toContain("isAbortError(cause)");
  expect(source).toContain("cause instanceof ControlApiError && cause.status === 401");
  expect(source).toContain("cause instanceof ControlApiError || cause instanceof TypeError");
  expect(source).toContain("throw cause");
  expect(source).toContain("const readinessFailure = createMemo(() => {");
  expect(source).toContain("if (readiness.loading) return undefined;");
  expect(source).toContain("onClick={retryReadiness}");
  expect(source).toContain('t("common.details")');
  expect(source).toContain('t("installStore.runDetails")');
  expect(source).toContain("!readinessFailure()");

  const readinessEffect = source.match(
    /createEffect\(\(\) => \{\n    if \(!readinessKey\(\)\) return;([\s\S]*?)\n  \}\);/,
  )?.[1];
  expect(readinessEffect).toBeDefined();
  expect(readinessEffect?.indexOf("if (readinessFailure()) return;")).toBeLessThan(
    readinessEffect?.indexOf('if (state === "ready") {'),
  );
  expect(readinessEffect).toContain("props.onDone();");
});

test("boundedRead retries transient failures and stops at its finite budget", async () => {
  let attempts = 0;
  const delays: number[] = [];
  const result = await boundedRead(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("transient");
      return "ready";
    },
    {
      attempts: 3,
      delayMs: 17,
      sleep: async (delay) => delays.push(delay),
    },
  );

  expect(result).toBe("ready");
  expect(attempts).toBe(3);
  expect(delays).toEqual([17, 17]);

  let permanentAttempts = 0;
  await expect(
    boundedRead(
      async () => {
        permanentAttempts += 1;
        throw new Error("permanent");
      },
      { attempts: 3, delayMs: 0, sleep: async () => undefined },
    ),
  ).rejects.toThrow("permanent");
  expect(permanentAttempts).toBe(3);
});

test("readInstallReadiness forwards one cancellation signal to both readers", async () => {
  const controller = new AbortController();
  let stateVersionsSignal: AbortSignal | undefined;
  let activitySignal: AbortSignal | undefined;

  const readiness = await readInstallReadiness(
    JSON.stringify(["capsule_1", "run_apply_1"]),
    {
      listStateVersions: async (_capsuleId, options) => {
        stateVersionsSignal = options?.signal;
        return [];
      },
      listCapsuleActivity: async (_capsuleId, _limit, options) => {
        activitySignal = options?.signal;
        return [];
      },
    },
    { signal: controller.signal },
  );

  expect(readiness).toBe("settling");
  expect(stateVersionsSignal).toBe(controller.signal);
  expect(activitySignal).toBe(controller.signal);
});

test("install readiness reads the app's sparse Activity without requiring Workspace membership", async () => {
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    if (path.includes("/state-versions")) {
      return Response.json({ stateVersions: [{
        id: "sv_shared", capsuleId: "cap_shared", createdByRunId: "apply_shared",
      }] });
    }
    if (path.startsWith("/api/v1/capsules/cap_shared/activity")) {
      return Response.json(path.includes("cursor=") ? { events: [{
        id: "act_pending", workspaceId: "ws_internal", action: "release_activation.pending",
        metadata: { capsuleId: "cap_shared", stateVersionId: "sv_shared" },
        createdAt: "2026-11-04T00:00:00Z",
      }] } : { events: [], nextCursor: "hidden_rows" });
    }
    return Response.json({ error: "forbidden" }, { status: 403 });
  }) as typeof fetch;
  try {
    expect(await readInstallReadiness(
      JSON.stringify(["cap_shared", "apply_shared"]),
      undefined,
      { attempts: 1 },
    )).toBe("activation_pending");
    expect(calls.filter((path) => path.includes("/activity"))).toEqual([
      "/api/v1/capsules/cap_shared/activity?limit=100",
      "/api/v1/capsules/cap_shared/activity?limit=100&cursor=hidden_rows",
    ]);
    expect(calls.some((path) => path.includes("/workspaces/"))).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("boundedRead propagates AbortError without retrying or delaying", async () => {
  const abortError = new DOMException("Request aborted", "AbortError");
  let attempts = 0;
  const delays: number[] = [];

  await expect(
    boundedRead(
      async () => {
        attempts += 1;
        throw abortError;
      },
      {
        attempts: 3,
        delayMs: 17,
        sleep: async (delay) => delays.push(delay),
      },
    ),
  ).rejects.toBe(abortError);

  expect(attempts).toBe(1);
  expect(delays).toEqual([]);

  const controller = new AbortController();
  const alreadyAborted = new DOMException("Request aborted", "AbortError");
  controller.abort(alreadyAborted);
  let skippedAttempts = 0;
  await expect(
    boundedRead(
      async () => {
        skippedAttempts += 1;
        return "unexpected";
      },
      { signal: controller.signal },
    ),
  ).rejects.toBe(alreadyAborted);
  expect(skippedAttempts).toBe(0);
});

test("install Run keeps a fallback read until a terminal state", () => {
  expect(installRunNeedsFallbackRead(undefined)).toBe(true);
  expect(installRunNeedsFallbackRead({ status: "queued" } as never)).toBe(
    true,
  );
  expect(installRunNeedsFallbackRead({ status: "running" } as never)).toBe(
    true,
  );
  for (const status of [
    "succeeded",
    "failed",
    "cancelled",
    "expired",
  ] as const) {
    expect(installRunNeedsFallbackRead({ status } as never)).toBe(false);
  }
});

// --- safety review of PR #622 -------------------------------------------------

test("a removal always needs the explicit confirmation, and zero deletions on it are unknown", async () => {
  const { reviewNeedsConfirmation, reviewSummary } = await import(
    resolve(root, "dashboard/src/views/new/InstallExecution.tsx")
  );
  const destroyPlan = { type: "destroy_plan", summary: { add: 0, change: 0, destroy: 0 } };
  expect(reviewSummary(destroyPlan)).toBeUndefined();
  expect(reviewSummary({ type: "destroy_plan", summary: { destroy: 3 } })).toEqual({ destroy: 3 });
  expect(reviewNeedsConfirmation(destroyPlan, "uninstall")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "destroy_plan", summary: { destroy: 2 } }, undefined)).toBe(true);
  // A review opened to uninstall stays gated even if a Plan reads clean.
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 1, change: 0, destroy: 0 } }, "uninstall")).toBe(true);
  // An ordinary clean Plan does not; unknown counts and deletions do.
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 1, change: 0, destroy: 0 } }, "update")).toBe(false);
  expect(reviewNeedsConfirmation({ type: "plan" }, "update")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "plan", summary: { destroy: 1 } }, "apply")).toBe(true);
  expect(reviewNeedsConfirmation({ type: "plan", summary: { add: 1 }, requiresApproval: true }, "apply")).toBe(true);
});

test("approving a removal asks first; it is never one click", () => {
  const approve = source.slice(source.indexOf("const approve = async () =>"), source.indexOf("const install = async () =>"));
  expect(approve).toContain("if (isRemoval()) {");
  expect(approve).toContain('title: t("run.approveConfirm.destroyTitle")');
  expect(approve).toContain("danger: true");
  expect(approve.indexOf("await confirm(")).toBeLessThan(approve.indexOf("approveRun("));
});

test("initial install retries use the shared selector and a fresh app read", () => {
  expect(source).toContain('getCapsule(capsuleId, { cache: "no-store", isCurrent })');
  expect(source).toContain("retryPlanForRun(previous, capsule, retryApi, isCurrent)");
  expect(source).toContain("const canRetryApply = () => isInstall();");
  expect(source).toContain("const applyRequiresRecovery = () => runApplyRequiresRecovery(runLatest());");
  expect(source).toContain("<Show when={!applyRequiresRecovery() && isInstall() && isApplyRun(current().type) && canRetryApply()}>");
  expect(source).toContain("<Show when={!applyRequiresRecovery() && isInstall() && isReviewRun(current().type)}>");
  expect(source).toContain("<Show when={!applyRequiresRecovery() && !isInstall() && canRestart()}>");
  expect(source).toContain("const canRestart = () => Boolean(props.onRestart) && (!isInstall() || !hasSeenApply());");
});

test("a review that cannot continue can always close", () => {
  // First read failed: Retry and Close.
  const firstRead = source.slice(source.indexOf("<Show when={run.error && !runLatest()}>"), source.indexOf("<Show when={runLatest()}>"));
  expect(firstRead).toContain("{closeButton()}");
  // An indeterminate Apply can be reconciled by reading history or closed.
  expect(source).toContain("<Show when={applyUnconfirmed() || stalePlan()}>{closeButton()}</Show>");
  const holdStart = source.indexOf('if (cause instanceof ControlApiIndeterminateError && cause.operation === "apply") {');
  expect(holdStart).toBeGreaterThan(-1);
  const hold = source.slice(holdStart, source.indexOf("} else {", holdStart));
  expect(hold).toContain('setError(t("run.applyUnconfirmed"));');
  expect(hold).toContain("await recoverApply(attempt);");
});
