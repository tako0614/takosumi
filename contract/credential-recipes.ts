import {
  isOpenTofuIdentifier,
  isProviderEnvName,
  isReservedProviderEnvName,
} from "./provider-env-rules.ts";

export type CredentialRecipeMaterialSource =
  "secret" | "value" | "generated" | "literal" | "user_defined";

export interface CredentialRecipeMaterial {
  readonly from: CredentialRecipeMaterialSource;
  readonly name?: string;
  readonly value?: string;
}

export interface CredentialRecipeFileMaterial extends CredentialRecipeMaterial {
  readonly envName?: string;
  readonly mode?: number;
}

export interface CredentialRecipePreRunAction {
  /**
   * Open action-driver token. Core validates it against the installed recipe
   * driver registry at dispatch time; adding a provider flow must not require a
   * shared-contract enum change.
   */
  readonly type: string;
  readonly inputs?: Readonly<Record<string, CredentialRecipeMaterial>>;
}

/**
 * Localized, non-secret presentation copy carried by a CredentialRecipe.
 * Locale keys are open BCP-47 language tags. Consumers fall back to `en`, then
 * to the first available value; adding a locale never changes execution.
 */
export type CredentialRecipePresentationText =
  string | Readonly<Record<string, string>>;

export interface CredentialRecipeInputHint {
  readonly label?: CredentialRecipePresentationText;
  readonly placeholder?: CredentialRecipePresentationText;
  readonly required?: boolean;
  /** A secret material is always rendered as secret even when this is false. */
  readonly secret?: boolean;
  /** Hides an env alias from the guided form without changing materialization. */
  readonly hidden?: boolean;
}

export interface CredentialRecipeSetupGuide {
  /** External provider/operator documentation or credential setup page. */
  readonly url: string;
  readonly steps?: readonly CredentialRecipePresentationText[];
}

/**
 * Optional dashboard/CLI guidance for one auth mode. This is presentation-only
 * metadata: it cannot admit a provider, create values, select a driver, or
 * alter the env/files/preRun recipe.
 */
export interface CredentialRecipeAuthModePresentation {
  /** Explicit opt-in to the generic Provider Connection form. */
  readonly showInConnectionSetup?: boolean;
  readonly displayName?: CredentialRecipePresentationText;
  readonly description?: CredentialRecipePresentationText;
  readonly setupGuide?: CredentialRecipeSetupGuide;
  /** Required non-secret fields edited by the form in scopeHints.providerConfig. */
  readonly providerConfigFields?: Readonly<Record<string, CredentialRecipePresentationText>>;
}

export interface CredentialRecipeAuthMode {
  readonly env?: Readonly<Record<string, CredentialRecipeMaterial>>;
  readonly files?: Readonly<Record<string, CredentialRecipeFileMaterial>>;
  readonly preRun?: CredentialRecipePreRunAction;
  /**
   * Declares that this mode stores no credential material and lets its exact
   * pre-run driver issue a credential only for a canonical, running Capsule
   * Run. This descriptor is closed deliberately: new authority modes require
   * a contract revision instead of provider-name or URL inference.
   */
  readonly runIssuance?: CredentialRecipeRunIssuance;
  /** Value-free opt-in for a provider that rereads a runner-owned token file. */
  readonly renewableEnv?: CredentialRecipeRenewableEnv;
  /**
   * Run-scoped sensitive provider inputs this auth mode's provider understands.
   * It declares only the PROTOCOL SHAPE — the two provider-block argument names
   * the provider reads. It never carries, names, or selects a value: the value
   * set is the Capsule's manifest-gated runtime binding profile, minted per Run
   * by the host and delivered to OpenTofu as an Apply-only ephemeral variable.
   */
  readonly runtimeInputs?: CredentialRecipeRuntimeInputs;
  /**
   * Optional service-side form hints. They are presentation only: Core derives
   * execution exclusively from env/files/preRun and never treats a hint as
   * credential material or admission authority.
   */
  readonly inputHints?: Readonly<Record<string, CredentialRecipeInputHint>>;
  readonly presentation?: CredentialRecipeAuthModePresentation;
}

/** One run-issued env value is projected to a rotating, run-private file. */
export interface CredentialRecipeRenewableEnv {
  readonly sourceEnvName: string;
  readonly fileEnvName: string;
  /** First exact release in the supported provider major that reads the file. */
  readonly minimumProviderVersion: string;
}

export function isCredentialRecipeRenewableEnv(
  value: unknown,
): value is CredentialRecipeRenewableEnv {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 3 &&
    typeof record.sourceEnvName === "string" &&
    typeof record.fileEnvName === "string" &&
    isProviderEnvName(record.sourceEnvName) &&
    isProviderEnvName(record.fileEnvName) &&
    !isReservedProviderEnvName(record.sourceEnvName) &&
    !isReservedProviderEnvName(record.fileEnvName) &&
    isExactProviderVersion(record.minimumProviderVersion) &&
    record.sourceEnvName !== record.fileEnvName;
}

export interface CredentialRecipeRunIssuance {
  readonly context: "capsule-run.v1";
  readonly operatorConnection: "workspace-bindable";
  readonly storedMaterial: "none";
  /** Exact host-owned audience. A recipe driver cannot redirect issuance. */
  readonly audience: string;
  /** Exact minimal scope set minted for every phase of this recipe mode. */
  readonly scopes: readonly string[];
}

export const PROVIDER_RUNTIME_INPUTS_CONTRACT =
  "takosumi.provider-runtime-inputs/v1" as const;

export const PROVIDER_RUNTIME_INPUTS_TARGET_CONTRACT =
  "takosumi.provider-runtime-inputs/v2" as const;

export interface CredentialRecipeRuntimeInputTarget {
  /** Provider-block argument receiving the target identity. */
  readonly argument: string;
  /** Child output that must be known at Plan and Apply configuration time. */
  readonly moduleOutput: string;
}

/**
 * Protocol shape for run-scoped sensitive provider inputs.
 *
 * The nonce and Apply-only sensitive map name the same inputs in both versions.
 * V2 additionally binds the provider to a plan-known child output. The
 * descriptor carries no material. The Capsule's manifest-gated runtime binding
 * profile still determines the exact input names, and the host mints the
 * values per Run.
 */
export type CredentialRecipeRuntimeInputs = {
  /** Provider-block argument receiving the plan-stable nonce. */
  readonly nonceArgument: string;
  /** Provider-block argument receiving the Apply-only sensitive map. */
  readonly mapArgument: string;
  /**
   * Lowest exact version in the provider major that accepts the arguments.
   *
   * Below it the arguments do not exist in the provider schema and a plan fails
   * with `Unsupported argument`, so the wiring must stay inert instead. It is a
   * property of the provider's own contract, which is why the recipe — the one
   * place that already knows which provider understands the protocol — is what
   * declares it. A later major is not evidence of the same protocol: it needs
   * its own declaration rather than inheriting this floor.
   */
  readonly minimumProviderVersion: string;
} & (
  | {
      readonly contract: typeof PROVIDER_RUNTIME_INPUTS_CONTRACT;
      readonly target?: never;
    }
  | {
      readonly contract: typeof PROVIDER_RUNTIME_INPUTS_TARGET_CONTRACT;
      readonly target: CredentialRecipeRuntimeInputTarget;
    }
);

/** Accept only the exact shape and distinct safe argument names of each version. */
export function isProviderRuntimeInputs(
  value: unknown,
): value is CredentialRecipeRuntimeInputs {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    !["contract", "nonceArgument", "mapArgument", "minimumProviderVersion"]
      .every((key) => Object.hasOwn(record, key)) ||
    !isRuntimeInputArgumentName(record.nonceArgument) ||
    !isRuntimeInputArgumentName(record.mapArgument) ||
    record.nonceArgument === record.mapArgument ||
    !isExactProviderVersion(record.minimumProviderVersion)
  ) return false;
  if (record.contract === PROVIDER_RUNTIME_INPUTS_CONTRACT) {
    return Object.keys(record).length === 4 && record.target === undefined;
  }
  if (record.contract !== PROVIDER_RUNTIME_INPUTS_TARGET_CONTRACT ||
      Object.keys(record).length !== 5 || !Object.hasOwn(record, "target")) return false;
  const target = record.target;
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  const fields = target as Record<string, unknown>;
  return Object.keys(fields).length === 2 &&
    Object.hasOwn(fields, "argument") && Object.hasOwn(fields, "moduleOutput") &&
    isRuntimeInputArgumentName(fields.argument) &&
    fields.argument !== record.nonceArgument && fields.argument !== record.mapArgument &&
    isOpenTofuIdentifier(fields.moduleOutput);
}

/** Snapshot a validated descriptor before pinning it on an installed Connection. */
export function copyProviderRuntimeInputs(
  value: CredentialRecipeRuntimeInputs,
): CredentialRecipeRuntimeInputs {
  return Object.freeze(value.target
    ? { ...value, target: Object.freeze({ ...value.target }) }
    : { ...value });
}

/** Set-exact comparison for the descriptor pinned on a recipe/Connection. */
export function sameProviderRuntimeInputs(
  left: unknown,
  right: unknown,
): boolean {
  return (
    isProviderRuntimeInputs(left) &&
    isProviderRuntimeInputs(right) &&
    left.contract === right.contract &&
    left.nonceArgument === right.nonceArgument &&
    left.mapArgument === right.mapArgument &&
    left.minimumProviderVersion === right.minimumProviderVersion &&
    left.target?.argument === right.target?.argument &&
    left.target?.moduleOutput === right.target?.moduleOutput
  );
}

/**
 * Whether a Capsule's pinned provider version PROVES the arguments exist.
 *
 * Only an exact version proves anything: a range, or no declared version at
 * all, could resolve to a provider release that never had them. An unproven
 * version leaves the wiring inert rather than baking arguments into a reviewed
 * root that the provider will reject. The floor proves support only within its
 * declared stable provider major; a later major may remove the protocol.
 * Major-zero and prerelease APIs are unstable, so only the declared exact
 * release proves support there. Build metadata never changes precedence.
 */
export function providerVersionMeetsRuntimeInputFloor(
  version: string | undefined,
  minimumProviderVersion: string,
): boolean {
  if (
    !isExactProviderVersion(version) ||
    !isExactProviderVersion(minimumProviderVersion)
  ) {
    return false;
  }
  const [versionCore, versionPre] = splitProviderVersion(version);
  const [minimumCore, minimumPre] = splitProviderVersion(minimumProviderVersion);
  if (versionCore[0] !== minimumCore[0]) return false;
  const precedence = compareExactProviderVersions(version, minimumProviderVersion);
  if (
    versionCore[0] === "0" || versionPre !== undefined || minimumPre !== undefined
  ) return precedence === 0;
  return precedence >= 0;
}

const EXACT_PROVIDER_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function isExactProviderVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = EXACT_PROVIDER_VERSION.exec(value);
  if (!match || match[0] !== value) return false;
  return !match[4]?.split(".").some((identifier) => /^0\d+$/u.test(identifier));
}

/** Semantic-version precedence: build metadata is ignored, prereleases rank low. */
function compareExactProviderVersions(left: string, right: string): number {
  const [leftCore, leftPre] = splitProviderVersion(left);
  const [rightCore, rightPre] = splitProviderVersion(right);
  for (let index = 0; index < 3; index++) {
    const difference = compareNumericIdentifiers(leftCore[index]!, rightCore[index]!);
    if (difference !== 0) return difference;
  }
  if (leftPre === undefined && rightPre === undefined) return 0;
  if (leftPre === undefined) return 1;
  if (rightPre === undefined) return -1;
  return comparePrereleaseIdentifiers(leftPre, rightPre);
}

function splitProviderVersion(
  value: string,
): [readonly string[], readonly string[] | undefined] {
  const withoutBuild = value.split("+", 1)[0]!;
  const dash = withoutBuild.indexOf("-");
  const core = (dash < 0 ? withoutBuild : withoutBuild.slice(0, dash))
    .split(".");
  const prerelease =
    dash < 0 ? undefined : withoutBuild.slice(dash + 1).split(".");
  return [core, prerelease];
}

function comparePrereleaseIdentifiers(
  left: readonly string[],
  right: readonly string[],
): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const leftNumeric = /^\d+$/u.test(leftPart);
    const rightNumeric = /^\d+$/u.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const difference = compareNumericIdentifiers(leftPart, rightPart);
      if (difference !== 0) return difference;
      continue;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

/** Decimal identifiers have no leading zeroes; compare without Number rounding. */
function compareNumericIdentifiers(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

function isRuntimeInputArgumentName(value: unknown): value is string {
  return isOpenTofuIdentifier(value) && value !== "alias";
}

/**
 * Machine-readable Provider Connection recipe contract.
 *
 * Service-installed recipes are guided setup and validation helpers. They do
 * not form a provider allowlist: arbitrary OpenTofu/Terraform providers can
 * still run with an installed `declaredEnv` recipe whose declared env/file
 * names become the run-local recipe. Recipe ids are opaque and Core assigns no
 * special behavior to a reference-catalog id.
 */
export interface CredentialRecipe {
  readonly id: string;
  readonly displayName: string;
  /** Optional opaque default copied to each ProviderConnection at creation. */
  readonly secretPartition?: string;
  readonly terraformSource: readonly string[] | "*";
  readonly envNames?: readonly string[];
  readonly requiredEnvGroups?: readonly (readonly string[])[];
  readonly declaredEnv?: boolean;
  readonly authModes: Readonly<Record<string, CredentialRecipeAuthMode>>;
}

export interface CredentialRecipeResponse {
  readonly recipe: CredentialRecipe;
}

/**
 * Non-secret, immutable credential delivery contract sent with one runner
 * dispatch and covered by the Run environment digest. The runner admits only
 * names/files present here; provider names never select an env catalog.
 */
export interface RunCredentialRecipeBinding {
  readonly providerSource: string;
  readonly alias?: string;
  readonly connectionId: string;
  readonly recipeId: string;
  readonly authMode: string;
  readonly envNames: readonly string[];
  readonly fileEnvNames: readonly string[];
  readonly requiredEnvGroups: readonly (readonly string[])[];
  readonly renewableEnv?: CredentialRecipeRenewableEnv;
}

export interface RunCredentialRecipeManifest {
  readonly bindings: readonly RunCredentialRecipeBinding[];
  readonly files?: readonly {
    readonly path: string;
    readonly mode: number;
    readonly envName?: string;
  }[];
}

export interface ListCredentialRecipesResponse {
  readonly recipes: readonly CredentialRecipe[];
}
import { INTERNAL_V1_PREFIX } from "./api-surface.ts";

export const CREDENTIAL_RECIPES_PATH =
  `${INTERNAL_V1_PREFIX}/credential-recipes` as const;
export const CREDENTIAL_RECIPE_PATH = (id: string): string =>
  `${CREDENTIAL_RECIPES_PATH}/${encodeURIComponent(id)}`;
