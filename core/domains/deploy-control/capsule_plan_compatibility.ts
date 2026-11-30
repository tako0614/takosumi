/** Plan-time CompatibilityReport selection, validation and Capsule pointer admission. */
import type { Capsule, CapsuleCompatibilityReport } from "takosumi-contract/capsules";
import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import type { PolicyConfig } from "takosumi-contract/install-configs";
import type { Source, SourceSnapshot } from "takosumi-contract/sources";
import type { SourcesService } from "../sources/mod.ts";
import {
  OpenTofuControllerError,
  workspaceManagementAdmissionConflictError,
} from "./errors.ts";
import { evaluateCompatibilityReportAgainstPolicy } from "./provider_policy.ts";
import {
  capsuleLifecycleExpected,
  type OpenTofuControlStore,
  type WorkspaceManagementAuthority,
} from "./store.ts";

type CompatibilityStore = Pick<
  OpenTofuControlStore,
  "getCapsuleCompatibilityReport" |
    "getLatestCapsuleCompatibilityReportForSourceSnapshot" |
    "updateCapsuleLifecycle"
>;

export class CapsulePlanCompatibility {
  readonly #store: CompatibilityStore;
  readonly #sourcesService?: Pick<SourcesService, "createCompatibilityCheck">;
  readonly #policyForCapsule: (capsule: Capsule) => Promise<PolicyConfig | undefined>;
  readonly #now: () => number;

  constructor(dependencies: {
    readonly store: CompatibilityStore;
    readonly sourcesService?: Pick<SourcesService, "createCompatibilityCheck">;
    readonly policyForCapsule: (capsule: Capsule) => Promise<PolicyConfig | undefined>;
    readonly now: () => number;
  }) {
    this.#store = dependencies.store;
    this.#sourcesService = dependencies.sourcesService;
    this.#policyForCapsule = dependencies.policyForCapsule;
    this.#now = dependencies.now;
  }

  assertCompatibilityReportRunnable(
    report: CapsuleCompatibilityReport,
    policy?: PolicyConfig,
  ): void {
    this.#assertCompatibilityReportRunnable(report, policy);
  }

  async ensureCapsuleCompatibilityReport(
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    modulePath: string | undefined,
    managementAuthority: WorkspaceManagementAuthority | null,
    executionAuthorityEpoch: number | undefined,
  ): Promise<CapsuleCompatibilityReport | undefined> {
    const existing = capsule.compatibilityReportId
      ? await this.#store.getCapsuleCompatibilityReport(
          capsule.compatibilityReportId,
        )
      : undefined;
    const policy = await this.#policyForCapsule(capsule);
    if (
      existing &&
      this.#isCompatibilityReportScopedToCapsulePlan(
        existing,
        capsule,
        source,
        snapshot,
        modulePath,
      )
    ) {
      this.#assertCompatibilityReportRunnable(existing, policy);
      return existing;
    }
    const preflight =
      await this.#store.getLatestCapsuleCompatibilityReportForSourceSnapshot(
        snapshot.id,
        {
          sourceId: source.id,
          capsuleId: capsule.id,
        },
      );
    // A preflight report that analyzed a different module path is not evidence
    // about this plan's module. That is an ordinary miss, not tampering, so
    // fall through to a fresh Capsule Gate run at the planned path rather than
    // reusing it.
    if (
      preflight &&
      this.#isCompatibilityReportScopedToCapsulePlan(
        preflight,
        capsule,
        source,
        snapshot,
        modulePath,
      )
    ) {
      this.#assertCompatibilityReportRunnable(preflight, policy);
      await this.#recordCapsuleCompatibility(
        capsule, preflight, executionAuthorityEpoch, managementAuthority,
      );
      return preflight;
    }
    if (!this.#sourcesService) {
      if (existing) {
        this.#assertCompatibilityReportScopedToCapsulePlan(
          existing,
          capsule,
          source,
          snapshot,
          modulePath,
        );
      }
      return undefined;
    }
    const { report } = await this.#sourcesService.createCompatibilityCheck(
      source.id,
      {
        sourceSnapshotId: snapshot.id,
        capsuleId: capsule.id,
        ...(modulePath ? { modulePath } : {}),
      },
      { kind: "captured", authority: managementAuthority },
    );
    this.#assertCompatibilityReportRunnable(report, policy);
    await this.#recordCapsuleCompatibility(
      capsule, report, executionAuthorityEpoch, managementAuthority,
    );
    return report;
  }

  async useCapsuleCompatibilityReportHint(
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    reportId: string,
    modulePath: string | undefined,
    executionAuthorityEpoch: number | undefined,
    managementAuthority: WorkspaceManagementAuthority | null,
  ): Promise<CapsuleCompatibilityReport> {
    const report = await this.#store.getCapsuleCompatibilityReport(reportId);
    if (!report) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_missing: ${reportId}`,
        { reason: "compatibility_report_missing" },
      );
    }
    this.#assertCompatibilityReportScopedToCapsulePlan(
      report,
      capsule,
      source,
      snapshot,
      modulePath,
    );
    const policy = await this.#policyForCapsule(capsule);
    this.#assertCompatibilityReportRunnable(report, policy);
    if (capsule.compatibilityReportId !== report.id) {
      await this.#recordCapsuleCompatibility(
        capsule, report, executionAuthorityEpoch, managementAuthority,
      );
    }
    return report;
  }

  async #recordCapsuleCompatibility(
    capsule: Capsule,
    report: CapsuleCompatibilityReport,
    epoch: number | undefined,
    managementAuthority: WorkspaceManagementAuthority | null,
  ): Promise<void> {
    // An immutable report can finish during drain; changing the Capsule's
    // current pointer is a new admission under the original Plan authority.
    if (managementAuthority === null) {
      throw workspaceManagementAdmissionConflictError();
    }
    if (epoch === undefined) {
      throw new OpenTofuControllerError(
        "not_found",
        `capsule ${capsule.id} not found`,
      );
    }
    const result = await this.#store.updateCapsuleLifecycle({
      capsuleId: capsule.id,
      expected: capsuleLifecycleExpected(capsule, epoch),
      mutation: {
        kind: "compatibility",
        reportId: report.id,
        status: report.level,
        expectedWorkspaceManagementAuthority: managementAuthority,
      },
      updatedAt: new Date(this.#now()).toISOString(),
    });
    if (result.kind === "updated") return;
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${capsule.id} lifecycle changed while recording compatibility`,
      { reason: "capsule_lifecycle_changed" },
    );
  }

  #isCompatibilityReportScopedToCapsulePlan(
    report: CapsuleCompatibilityReport,
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    modulePath: string | undefined,
  ): boolean {
    return (
      report.sourceSnapshotId === snapshot.id &&
      (!report.sourceId || report.sourceId === source.id) &&
      (!report.capsuleId || report.capsuleId === capsule.id) &&
      this.#isCompatibilityReportForPlannedModule(report, modulePath)
    );
  }

  /**
   * A report only reviewed the module it was analyzed for. The plan executes
   * `InstallConfig.modulePath`, so a report produced for a benign sibling
   * module in the same snapshot must never gate it. A report written before the
   * analyzed path was recorded is unknown, not root, and is never reusable.
   */
  #isCompatibilityReportForPlannedModule(
    report: CapsuleCompatibilityReport,
    modulePath: string | undefined,
  ): boolean {
    if (!report.modulePath) return false;
    return (
      normalizeCompatibilityReportModulePath(report.modulePath) ===
      normalizeCompatibilityReportModulePath(modulePath)
    );
  }

  #assertCompatibilityReportScopedToCapsulePlan(
    report: CapsuleCompatibilityReport,
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    modulePath: string | undefined,
  ): void {
    if (report.sourceSnapshotId !== snapshot.id) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_snapshot_mismatch: plan uses SourceSnapshot ` +
          `${snapshot.id} but report ${report.id} was created for ` +
          `${report.sourceSnapshotId}`,
        { reason: "compatibility_report_snapshot_mismatch" },
      );
    }
    if (report.sourceId && report.sourceId !== source.id) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_source_mismatch: plan uses Source ${source.id} ` +
          `but report ${report.id} was created for ${report.sourceId}`,
        { reason: "compatibility_report_source_mismatch" },
      );
    }
    if (report.capsuleId && report.capsuleId !== capsule.id) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_capsule_mismatch: plan uses Capsule ` +
          `${capsule.id} but report ${report.id} was created for ` +
          `${report.capsuleId}`,
        { reason: "compatibility_report_capsule_mismatch" },
      );
    }
    if (!this.#isCompatibilityReportForPlannedModule(report, modulePath)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_module_path_mismatch: plan executes module path ` +
          `${normalizeCompatibilityReportModulePath(modulePath)} but report ` +
          `${report.id} analyzed ` +
          `${report.modulePath ? normalizeCompatibilityReportModulePath(report.modulePath) : "an unrecorded path"}`,
        { reason: "compatibility_report_module_path_mismatch" },
      );
    }
  }

  #assertCompatibilityReportRunnable(
    report: CapsuleCompatibilityReport,
    policy?: PolicyConfig,
  ): void {
    const evaluation = evaluateCompatibilityReportAgainstPolicy(report, policy);
    if (evaluation.runnable) {
      return;
    }
    throw new OpenTofuControllerError(
      "failed_precondition",
      evaluation.reasons[0] ??
        `compatibility_report_not_runnable: report ${report.id} is ${report.level}`,
      { reason: "compatibility_report_not_runnable" },
    );
  }

}
