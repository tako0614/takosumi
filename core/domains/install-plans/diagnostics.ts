import type { GitInstallPlanDiagnostic } from "takosumi-contract";

const MAX_DIAGNOSTIC_CODE = 64;
const MAX_DIAGNOSTIC_MESSAGE = 256;
const MAX_DIAGNOSTIC_REASON = 128;
const DIAGNOSTIC_TOKEN = /^[A-Za-z][A-Za-z0-9._:-]*$/u;

export function boundedDiagnostic(
  diagnostic: GitInstallPlanDiagnostic,
): GitInstallPlanDiagnostic {
  const code = /^[A-Za-z][A-Za-z0-9._:-]{0,63}$/u.test(diagnostic.code)
    ? diagnostic.code
    : "install_plan_failed";
  const message = diagnostic.message
    .replace(/[\r\n\0]/gu, " ")
    .slice(0, MAX_DIAGNOSTIC_MESSAGE);
  const controllerCode = boundedDiagnosticToken(
    diagnostic.controllerCode,
    MAX_DIAGNOSTIC_CODE,
  );
  const reason = boundedDiagnosticToken(
    diagnostic.reason,
    MAX_DIAGNOSTIC_REASON,
  );
  return {
    code: code.slice(0, MAX_DIAGNOSTIC_CODE),
    message:
      message || "Takosumi could not safely advance this install plan.",
    ...(diagnostic.planCreationStage === "source" ||
    diagnostic.planCreationStage === "preparation" ||
    diagnostic.planCreationStage === "create"
      ? { planCreationStage: diagnostic.planCreationStage }
      : {}),
    ...(controllerCode ? { controllerCode } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function boundedDiagnosticReason(
  reason: string | undefined,
): string | undefined {
  return boundedDiagnosticToken(reason, MAX_DIAGNOSTIC_REASON);
}

function boundedDiagnosticToken(
  value: string | undefined,
  maxLength: number,
): string | undefined {
  if (!value || value.length > maxLength || !DIAGNOSTIC_TOKEN.test(value)) {
    return undefined;
  }
  return value;
}
