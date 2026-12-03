import { createSignal } from "solid-js";
import { recoverApplyRun } from "../../lib/apply-run-recovery.ts";
import type { Run } from "../../lib/control-api.ts";

export interface ApplyAttempt {
  readonly plan: Run;
  readonly epoch: number;
}

/** Holds an unconfirmed Apply and owns the read that can resolve it. */
export function createRunApplyRecovery(ownsApply: (attempt: ApplyAttempt) => boolean) {
  const [unconfirmed, setUnconfirmed] = createSignal<ApplyAttempt>();
  const [checking, setChecking] = createSignal(false);
  let activeRead: AbortController | undefined;
  const abort = () => activeRead?.abort();
  const clearUnconfirmed = () => setUnconfirmed(undefined);

  const recover = async (attempt: ApplyAttempt): Promise<Run | undefined> => {
    if (!ownsApply(attempt) || unconfirmed() !== attempt) return;
    const controller = new AbortController();
    abort();
    activeRead = controller;
    setChecking(true);
    try {
      return await recoverApplyRun(attempt.plan, {
        signal: controller.signal,
        isCurrent: () => ownsApply(attempt) && unconfirmed() === attempt,
      });
    } finally {
      if (activeRead === controller) {
        activeRead = undefined;
        if (ownsApply(attempt)) setChecking(false);
      }
    }
  };

  return {
    unconfirmed,
    checking,
    markUnconfirmed: (attempt: ApplyAttempt) => setUnconfirmed(attempt),
    clearUnconfirmed,
    recover,
    abort,
    reset: () => {
      abort();
      clearUnconfirmed();
      setChecking(false);
    },
  };
}
