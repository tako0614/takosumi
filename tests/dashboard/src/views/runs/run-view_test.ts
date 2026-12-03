import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";

const source = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/views/runs/RunView.tsx",
  ),
  "utf8",
);
const planResourceListSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/components/run/PlanResourceList.tsx",
  ),
  "utf8",
);

describe("RunView", () => {
  test("the Run ledger no longer becomes a second install screen", () => {
    expect(source).not.toContain("InstallProgressCard");
    expect(source).not.toContain("installScreen");
    expect(source).not.toContain("auto=install");
    const css = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../../dashboard/src/styles/app-views.css",
      ),
      "utf8",
    );
    expect(css).not.toContain(".av-install-spin");
    expect(css).not.toContain(".av-install-steps");
    expect(css).not.toContain(".av-install-mk");
    expect(source).toContain('class="av-run-spinner"');
  });

  test("labels a succeeded review run awaiting its deploy 実行待ち, not 成功", () => {
    // The header badge must agree with the deploy CTA it renders right below: a
    // deployable succeeded plan reads 実行待ち (ready to run — the remaining
    // step is execution), reserving 承認待ち for runs whose backend status
    // genuinely still needs approval. Either way it must never claim 成功.
    expect(source).toMatch(
      /const displayStatus = \(r: Run\): Run\["status"\] \| "ready_to_deploy" =>\s*\n?\s*isDeployableRun\(r\) \? "ready_to_deploy" : r\.status;/,
    );
    expect(source).toContain("status={displayStatus(r())}");
    // The raw status must no longer drive the header badge directly.
    expect(source).not.toContain("status={r().status}");
  });

  test("deploy CTA follows the SHARED approval predicate over the sibling ledger", () => {
    // An already-applied plan opened from history must not present 承認待ち +
    // an active デプロイを実行 CTA: the run list's semantics (any apply /
    // an explicitly linked destroy_apply consumes the approval) are shared via
    // lib/run-approval.ts, and RunView feeds it the app's Run ledger.
    expect(source).toContain('from "../../lib/run-approval.ts"');
    expect(source).toContain("isDeployApprovalCandidate");
    expect(source).toContain("awaitsDeployApproval(r, siblings)");
    expect(source).toContain("listPlanApplyRunsWithDeadline({ capsuleId, id, workspaceId, type }, readOptions(scope))");
    // A failed or unfinished ledger cannot prove approval is still open.
    expect(source).toContain("if (siblings === undefined) return false;");
    expect(source).toContain("if (siblingRuns.error || siblingRuns.loading) return false;");
    expect(source).toContain("retry: refetchSiblingRuns");
    // A consumed approval settles the summary instead of claiming "ready".
    expect(source).toContain("deployApprovalConsumed(r)");
    expect(source).toContain('t("run.summary.alreadyApplied")');
    expect(ja["run.summary.alreadyApplied"].length).toBeGreaterThan(0);
    expect(en["run.summary.alreadyApplied"].length).toBeGreaterThan(0);
  });

  test("a retained Restore Run has a history message and both approval guards apply", () => {
    expect(source).toContain('canApproveRun(r) && reviewState(r) === "ready"');
    expect(source).toContain('<Show when={canApproveCurrentRun(r()) && !heldUninstallApp(r())}>');
    expect(source).toContain('if (isRouting() || !r || !canApproveCurrentRun(r) || approve.busy() || heldUninstallApp(r)) return;');
    expect(source).toContain('if (isRouting() || !ownsApply(attempt) || !canApproveCurrentRun(current) || heldUninstallApp(current)) return;');
    expect(source).toContain('if (!ok || !ownsApply(attempt) || !canApproveCurrentRun(runLatest()) || approve.busy() || heldUninstallApp(r)) return;');
    expect(source).toContain('if (r.type === "restore" && r.status === "waiting_approval")');
    expect(source).toContain('t("run.summary.restoreApprovalRetired")');
    expect(source).not.toContain('run.approveConfirm.restore');
    expect(source).toContain('if (r.type !== "destroy_plan")');
    expect(source).toContain('title: t("run.approveConfirm.destroyTitle")');
    expect(en["run.summary.restoreApprovalRetired"]).toContain("legacy restore request");
    expect(ja["run.summary.restoreApprovalRetired"]).toContain("承認受付は終了");
  });

  test("timeout recovery uses the exact Apply Run -> Plan Run relation", () => {
    const recovery = readFileSync(resolve(import.meta.dir, "../../../../../dashboard/src/lib/apply-run-recovery.ts"), "utf8");
    const controller = readFileSync(resolve(import.meta.dir, "../../../../../dashboard/src/views/runs/run-apply-recovery.ts"), "utf8");
    expect(source).toContain("createRunApplyRecovery(ownsApply)");
    expect(controller).toContain("recoverApplyRun(attempt.plan,");
    expect(recovery).toContain("listPlanApplyRuns(plan,");
    expect(recovery).toContain("current?.id === candidate.id && matchesReviewedApplyRun(plan, current)");
    expect(recovery).not.toContain("Date.parse(");
  });

  test("summary-less runs are honest: no fake zeros, fail-closed destructive gate", () => {
    // 2a: a settled run with neither run.summary nor log-derived items says
    // "no record", never 作成0/変更0/削除0; apply-family terminal runs get the
    // past-tense heading.
    expect(source).toContain("changeCountsKnownForRun");
    expect(source).toContain('t("run.changes.noRecord")');
    expect(source).toContain('"run.changes.titleDone"');
    expect(ja["run.changes.titleDone"]).toBe("変更された内容");
    expect(en["run.changes.titleDone"]).toBe("What changed");
    expect(ja["run.changes.noRecord"].length).toBeGreaterThan(0);
    expect(en["run.changes.noRecord"].length).toBeGreaterThan(0);
    // 2b: unknown counts must gate as destructive (explicit confirmation)...
    expect(source).toMatch(
      /changeCounts\(\)\.delete > 0 \|\|\s*\n?\s*!changeCountsKnown\(\)\)/,
    );
    // Nothing on the run page applies automatically (TASK-0115): no
    // ?auto=update flow, no consent token, no auto-continue.
    expect(source).not.toContain("auto-apply-consent");
    expect(source).not.toContain("autoContinue");
    expect(source).not.toContain("useSearchParams");
    // Confirmation is a local review step over structured Run facts. There is
    // no server-error prose fallback and no retired confirmDestructive field.
    expect(source).toContain("confirmedReview !== true");
    expect(source).not.toContain("isDestructiveConfirmationRequired");
    expect(source).not.toContain("confirmDestructive");
  });

  test("successful state recovery is not presented as a successful deploy", () => {
    expect(source).toContain('r.type === "state_recovery" && r.status === "succeeded"');
    expect(source).toContain('t("run.summary.stateRecoverySucceeded")');
    expect(source).toContain('t("run.summary.stateRecoverySucceededHint")');
    expect(ja["run.summary.stateRecoverySucceeded"]).toContain("状態データ");
    expect(ja["run.summary.stateRecoverySucceededHint"]).toContain("失敗したまま");
    expect(en["run.summary.stateRecoverySucceeded"]).toContain("does not mean the apply succeeded");
    expect(en["run.summary.stateRecoverySucceededHint"]).toContain("remains failed");
  });

  test("refetches never unmount the console into a skeleton", () => {
    // The 3s fallback poll / visibility refetch / approve refetch all flip
    // run.loading — the skeleton is for the INITIAL load only (mirrors
    // RunGroupView), and `.latest` keeps rendering during refetches.
    expect(source).toContain(
      "<Match when={run.loading && !run.error && !runLatest()}>",
    );
    expect(source).not.toContain("<Match when={run.loading}>");
  });

  test("try again re-plans through the shared retry selector", () => {
    // Behavior lives in lib/run-retry.ts (tests/dashboard/src/views/runs/
    // run-retry_test.ts); the run page and the app page both call it.
    expect(source).toContain("defaultRetryPlanApi(revisionRetryAttempts, rollbackAttemptKeys,");
    expect(source).toContain("rollbackAttemptKeys.clear();");
    expect(source).toContain("retryPlanForRun(currentRun, capsule, retryApi, isCurrent)");
    expect(source).toContain("const capsule = await getCapsule(instId, { isCurrent });");
  });

  test("a failed first-install Plan abandons its stale snapshot before rebuilding from latest source", () => {
    const restart = source.slice(
      source.indexOf("const restartFailedInitialPlan"),
      source.indexOf("const retryPlan"),
    );
    expect(restart).toContain('currentRun.type !== "plan"');
    expect(restart).toContain("currentCapsule.currentStateGeneration !== 0");
    expect(restart).toContain("currentCapsule.currentStateVersionId");
    expect(restart).toContain("getSource(currentCapsule.sourceId, { isCurrent })");
    expect(restart).toContain("getInstallConfig(currentCapsule.installConfigId, { isCurrent })");
    expect(restart).toContain("installReturnPathFromPrefill({");
    expect(restart).not.toContain("ref:");
    expect(restart).toContain("await abandonUnappliedCapsule({");
    expect(restart).toContain("workspaceId: currentCapsule.workspaceId");
    expect(restart).toContain("if (!abandoned)");
    expect(restart).toContain("pendingRestart?.isCurrent()");
    expect(restart).toContain("pendingRestart.sourceId === currentCapsule.sourceId");
    expect(restart).toContain("alreadyDeleted");
    expect(restart.indexOf("getSource(currentCapsule.sourceId, { isCurrent })")).toBeLessThan(
      restart.indexOf("await abandonUnappliedCapsule"),
    );
    expect(restart.indexOf("await abandonUnappliedCapsule")).toBeLessThan(
      restart.indexOf("navigate("),
    );
    expect(source).toContain("ordinaryRetryAllowed()");
    expect(source).toContain("capsuleLatest()?.id !== r.capsuleId");
    expect(source).toContain('t("run.restartLatestSource")');
    expect(ja["run.restartLatestSource"]).toContain("最新のソース");
    expect(en["run.restartLatestSource"]).toContain("latest source");
    expect(ja["run.restartLatestSourceConfirm.message"]).toContain(
      "履歴は残ります",
    );
    expect(en["run.restartLatestSourceConfirm.message"]).toContain(
      "stays in history",
    );
  });

  test("terminal applies clear the install-config list cache with the rest", () => {
    expect(source).toContain("clearInstallConfigListCache(workspaceId)");
  });

  test("cancelling a run requires an explicit named confirmation", () => {
    expect(source).toContain("useConfirmDialog");
    expect(source).toContain('t("run.cancelConfirm.title")');
    expect(source).toContain(
      't("run.cancelConfirm.message", { name, operation })',
    );
    expect(source).toContain(
      't("run.cancelConfirm.messageGeneric", { operation })',
    );
    expect(source).toContain("onClick={() => void confirmCancel()}");
    // The one-click path must be gone.
    expect(source).not.toContain("onClick={() => void cancel.run()}");
    expect(ja["run.cancelConfirm.message"]).toContain("{name}");
    expect(ja["run.cancelConfirm.message"]).toContain("{operation}");
    expect(en["run.cancelConfirm.message"]).toContain("{name}");
    expect(en["run.cancelConfirm.message"]).toContain("{operation}");
  });

  test("the cancel control only offers what the run API accepts", () => {
    // A live apply sat in `running` for ~29 minutes while this screen kept
    // offering Cancel and `POST /api/v1/runs/:id/cancel` answered 409 every
    // time. Visibility now derives from the shared predicate that mirrors
    // `#cancelRun` (`lib/run-cancel.ts`), not from a blanket status list.
    expect(source).toContain(
      'import { canCancelRun } from "../../lib/run-cancel.ts";',
    );
    expect(source).toContain("canCancelRun(r)");
    // The old inline `queued || running || waiting_approval` union must not
    // come back: `running` is precisely what the API refuses to cancel.
    expect(source).not.toMatch(/s === "queued" \|\| s === "running"/);
  });

  test("distinguishes a missing run from a transient load failure", () => {
    // The Run endpoint expresses absence as HTTP 404. A stale error code in
    // a transient response cannot turn a recoverable read into a missing Run.
    expect(source).toContain("error instanceof ControlApiError && error.status === 404");
    expect(source).toContain('"run.accessDeniedMessage" : "run.notFoundMessage"');
    expect(source).toContain('t("run.loadFailedTitle")');
    expect(source).toContain("onClick={() => void refetchRun()}");
    expect(source).toContain('t("common.retry")');
    expect(ja["run.loadFailedTitle"]).toBe("実行を読み込めませんでした");
    expect(en["run.loadFailedTitle"]).toBe("Couldn't load this run");
  });

  test("allows the full Plan change list to be reviewed above the initial limit", () => {
    // The list lives in the shared PlanResourceList component RunView renders.
    expect(source).toContain("<PlanResourceList resources={planResources()} />");
    expect(planResourceListSource).toContain(
      "const [expanded, setExpanded] = createSignal(false)",
    );
    expect(planResourceListSource).toMatch(
      /expanded\(\)\s*\? actionable\(\)\s*:\s*actionable\(\)\.slice\(0, PLAN_RESOURCE_REVIEW_LIMIT\)/,
    );
    expect(planResourceListSource).toContain("onClick={() => setExpanded(true)}");
    expect(planResourceListSource).toContain(
      't("run.resources.more", { n: hiddenCount() })',
    );
  });
});
