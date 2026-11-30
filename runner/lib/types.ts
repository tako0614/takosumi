// runner/lib/types.ts
//
// Shared type and interface declarations for the OpenTofu runner.
//
// Pure code-motion out of runner/entrypoint.ts (P3 god-file split). No
// behavior change; see runner/entrypoint.ts for the re-exported public surface.

export type OpenTofuRunAction =
  "plan" | "apply" | "destroy" | "compatibility_check" |
  "compatibility_check_mirror_only" | "backup" | "release";
export type OpenTofuOperation = "create" | "update" | "destroy";
export type JsonRecord = Record<string, unknown>;
export type RunRequest = {
  readonly action?: unknown;
  readonly runId?: unknown;
  readonly request?: unknown;
};

/** Current runner input. */
export interface OpenTofuModuleSource {
  readonly kind: "git";
  readonly url: string;
  readonly ref?: string;
  readonly commit?: string;
  readonly modulePath?: string;
}

/** Internal identity for the pre-v1 source-less destroy drain only. */
export interface LegacySourcelessDestroyModuleSource {
  readonly kind: "operator_module";
  readonly digest: string;
}

export type OpenTofuExecutionSource =
  | OpenTofuModuleSource
  | LegacySourcelessDestroyModuleSource;

export interface RunWorkspace {
  readonly root: string;
  readonly sourceRoot: string;
  readonly moduleDir: string;
  readonly planPath: string;
  /** Exact post-init `.terraform.lock.hcl` bytes retained for private promotion. */
  readonly providerLockfilePath: string;
  readonly restoredStatePath: string;
  readonly moduleInfoPath: string;
  // Generated-root workspace dirs. `generatedRootDir` is where tofu runs (it
  // holds the generated root module + child module); `artifactDir`
  // receives runner-produced backup/provider-snapshot metadata artifacts.
  readonly generatedRootDir: string;
  readonly childModuleDir: string;
  readonly artifactDir: string;
}

/** Generated root module HCL files (filename -> content). */
export interface GeneratedRoot {
  readonly files: Record<string, string>;
}

/** Module sidecar for the marked pre-v1 source-less destroy drain only. */
export interface OperatorModule {
  readonly files: readonly OperatorModuleFile[];
}

export interface OperatorModuleFile {
  readonly path: string;
  readonly text: string;
}

export interface SourceBuildCommand {
  readonly argv: readonly string[];
  readonly workingDirectory?: string;
}

export interface SourceBuildConfig {
  readonly commands: readonly SourceBuildCommand[];
  readonly outputs: readonly string[];
}

export interface BackupSpec {
  readonly mode: "provider_snapshot" | "custom_command";
  readonly command?: readonly string[];
  readonly outputPath: string;
  /** Exact operator-installed adapter selected by BackupConfig. */
  readonly adapterId?: string;
}

export interface ReleaseCommandSpec {
  readonly id: string;
  readonly command: readonly string[];
  readonly workingDirectory?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutSeconds?: number;
}

export interface ReleaseSpec {
  readonly commands: readonly ReleaseCommandSpec[];
  /** Optional InstallConfig source preparation before release credentials. */
  readonly sourceBuild?: SourceBuildConfig;
  readonly outputs?: JsonRecord;
  readonly activation?: ReleaseActivationSpec;
  readonly providerConfigurations: import("../../contract/provider-configurations.ts").ProviderConfigurationsEnvelope;
}

export interface ReleaseActivationSpec {
  readonly applyRunId?: string;
  readonly workspaceId?: string;
  readonly capsuleId?: string;
  readonly stateVersionId?: string;
  /** Immutable SourceSnapshot identity used for this release command. */
  readonly sourceSnapshotId?: string;
  /** Lowercase immutable Git commit pinned by the SourceSnapshot. */
  readonly sourceCommit?: string;
}

/**
 * One provider instance's run-scoped sensitive `map(string)`, bound to the exact
 * generated-root ephemeral variable that carries it. Dispatch-only: it never
 * reaches argv, env, a file, the plan, or state.
 */
export interface RuntimeInputsDispatch {
  /** Exact generated-root ephemeral variable name. */
  readonly variableName: string;
  /** Exact deliverable binding names, sorted and unique. */
  readonly names: readonly string[];
  /** Empty at plan/destroy; exactly `names` at a create/update apply. */
  readonly values: Readonly<Record<string, string>>;
}

/** Signed per-Run grant for one explicitly declared opaque Capsule file slot. */
export interface PrivateRunFileDispatch {
  readonly slot: string;
  readonly endpoint: string;
  readonly grant: string;
}

export interface PrivateRunFileRefreshOwner {
  readonly kind: "plan" | "apply";
  readonly id: string;
}

/** The live subprocess handle exposed to command observers. */
export interface SpawnedCommand {
  readonly pid: number;
  readonly exited: Promise<number>;
}

export interface CommandContext {
  readonly env: Record<string, string>;
  /** Cooperative cancellation propagated from the control-plane run fence. */
  readonly signal?: AbortSignal;
  readonly credentialManifest?: import("../../contract/credential-recipes.ts").RunCredentialRecipeManifest;
  readonly credentialFiles?: readonly ProviderCredentialFile[];
  /** Run-scoped provider env values projected into atomically rotated files. */
  readonly renewableCredentials?: readonly RenewableCredentialProjection[];
  /** Value-free identity of the exact run credential manifest. */
  readonly credentialManifestDigest?: string;
  readonly credentialRefreshOwner?: CredentialRefreshOwner;
  /** Initial accepted refresh sequence, supplied by the private runner relay. */
  readonly credentialRefreshSequence?: number;
  /**
   * Apply-only sensitive provider inputs supplied to `tofu` on standard input as
   * an ephemeral variable file. Present for plan and apply alike so OpenTofu's
   * plan/apply ephemeral-variable symmetry is satisfied.
   */
  readonly runtimeInputs?: readonly RuntimeInputsDispatch[];
  /** Run-scoped opaque grants; materialized only into the OpenTofu process env. */
  readonly privateRunFiles?: readonly PrivateRunFileDispatch[];
  /** Private descriptor-file path; projected only at the trusted OpenTofu spawn seam. */
  readonly privateRunFilesFile?: string;
  readonly privateRunFileRefreshOwner?: PrivateRunFileRefreshOwner;
  readonly redactionValues?: readonly string[];
  readonly timeoutMs?: number;
  readonly sourceArchiveMaxBytes?: number;
  readonly sourceArchiveMaxDecompressedBytes?: number;
  /** Internal lower limit; never raises the fixed source archive ceiling. */
  readonly sourceArchiveMaxEntries?: number;
}

export interface RenewableCredentialProjection {
  readonly providerSource: string;
  readonly connectionId: string;
  readonly sourceEnvName: string;
  readonly fileEnvName: string;
  readonly expiresAt: string;
  readonly initialValue: string;
}

export interface RunCredentialRefreshUpdate {
  readonly owner: CredentialRefreshOwner;
  readonly runnerRunId: string;
  readonly manifestDigest: string;
  readonly sequence: number;
  readonly credentials: readonly {
    readonly providerSource: string;
    readonly connectionId: string;
    readonly sourceEnvName: string;
    readonly fileEnvName: string;
    readonly expiresAt: string;
    readonly value: string;
  }[];
}

export interface CredentialRefreshSessionMetadata {
  readonly owner: CredentialRefreshOwner;
  readonly runnerRunId: string;
  readonly manifestDigest: string;
  readonly sequence: number;
}

export interface CredentialRefreshOwner {
  readonly kind: "plan" | "apply";
  readonly id: string;
}

export interface ProviderCredentialFile {
  readonly path: string;
  readonly mode: number;
  readonly content: string;
  readonly envName?: string;
}

/** Runner-private release payload; never part of provider credentials or Run state. */
export interface RuntimeSecretFileDispatch {
  readonly path: string;
  readonly mode: 384;
  readonly content: string;
  readonly envName: string;
  readonly secretNames: readonly string[];
}

export interface RuntimeSecretFilesDispatch {
  readonly contract: "takosumi.runner-runtime-secret-files/v1";
  readonly profileDigest: `sha256:${string}`;
  readonly files: readonly [RuntimeSecretFileDispatch];
}

/** Selector-only plan scope projection received from the control-plane policy. */
export interface PlanScopeSelector {
  readonly resourceTypePattern: string;
  readonly dimensions: Readonly<Record<string, string>>;
}

export interface PlanResponseOptions {
  readonly operation: OpenTofuOperation;
  /** Apply provider observations to state only; never mutate provider resources. */
  readonly refreshOnly?: boolean;
  readonly commandContext: CommandContext;
  readonly requiredProviders: readonly string[];
  /** Exact selected/reachable provider graph sealed before credentialed init. */
  readonly providerScan: TerraformTreeProviderScan;
  /**
   * Explicit output projection requested by the control plane. The runner uses
   * only the `from` and `sensitive` fields to return fully-known, non-sensitive
   * planned outputs; arbitrary plan values never cross the runner boundary.
   */
  readonly outputAllowlist?: Readonly<
    Record<
      string,
      {
        readonly from: string;
        readonly sensitive?: boolean;
      }
    >
  >;
  readonly requiredOutputNames?: readonly string[];
  readonly providerInstallationPolicy?: {
    readonly requireMirror: boolean;
  };
  readonly scopeSelectors?: readonly PlanScopeSelector[];
  readonly buildLog?: string;
  readonly variableFilePath?: string;
  readonly extra?: JsonRecord;
}
export interface SourceSyncSource {
  readonly url: string;
  readonly ref: string;
  readonly path: string;
}

export interface SourceCredentialFile {
  readonly path: string;
  readonly mode: number;
  readonly content: string;
}

export interface SourceCredentials {
  readonly env: Record<string, string>;
  readonly files: readonly SourceCredentialFile[];
}

export interface SourceGitContext {
  readonly context: CommandContext;
}

export interface TarVerboseEntry {
  readonly type: string;
  readonly path: string;
  readonly size: number;
}

export interface PreparedProviderCredentialFiles {
  readonly context: CommandContext;
  /** Internal borrow for nested runtime-secret preparation; parent owns release. */
  readonly phaseBorrow: { poison(): void };
  readonly cleanup: () => Promise<void>;
}

export interface PreparedRuntimeSecretFiles {
  readonly context: CommandContext;
  readonly cleanup: () => Promise<void>;
}

/**
 * Result of walking a generated root for declared provider sources.
 * `complete` is false when the walk stopped early, so callers can tell a clean
 * tree apart from one the runner failed to read in full.
 */
export interface TerraformTreeProviderScan {
  readonly providers: readonly string[];
  readonly requirements: readonly import("../../lib/opentofu-configuration/src/mod.ts").OpenTofuRootProviderRequirement[];
  readonly files: readonly import("../../lib/opentofu-configuration/src/mod.ts").OpenTofuSourceFile[];
  readonly diagnostics: readonly import("../../lib/opentofu-configuration/src/mod.ts").OpenTofuConfigurationDiagnostic[];
  readonly complete: boolean;
}

export interface RunnerPolicyBeforeInitOptions {
  readonly allowProviderFreeGeneratedRoot?: boolean;
  readonly requiredProviders?: readonly string[];
  /**
   * `false` when the generated-root provider scan hit its file/byte caps or
   * could not read a config file. A partial scan cannot be told apart from a
   * clean one, so a profile that carries a provider policy must refuse to init
   * rather than enforce the policy against an incomplete provider list.
   */
  readonly providerScanComplete?: boolean;
}

export interface StrictProviderMirrorAttestation {
  readonly providers: readonly string[];
  readonly cliConfigPath: string;
  readonly cliConfigDigest: string;
}

export interface ProviderMirrorInit {
  readonly commandContext: CommandContext;
  /** Absent in strict mirror mode: those runs install only from the mirror. */
  readonly providerCacheDir?: string;
  readonly sharedProviderCache: boolean;
  readonly attestation?: StrictProviderMirrorAttestation;
}
