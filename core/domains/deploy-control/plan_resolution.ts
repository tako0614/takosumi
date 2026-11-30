/**
 * Pre-dispatch plan resolution: the "what to run" computation that turns a plan
 * request + ProviderBinding + Capsule into the resolved provider context before
 * a run is dispatched.
 *
 * A cohesive collaborator pulled out of `OpenTofuController`: it owns
 * provider aliases and non-secret provider configuration.
 *
 * These transform a plan request into the resolved providers / generated root
 * BEFORE the run is dispatched; the run dispatch + the per-phase credential mint
 * + the policy engine stay on the controller (they are coupled to the run-engine
 * mutation path). Behavior is identical to the prior inline controller methods:
 * exact signatures, error codes (`invalid_argument` / `failed_precondition` with
 * the same messages), and ordering are preserved.
 *
 * The provider resolution dependency is threaded in as a port:
 *   - `resolveCapsuleProviderBindingsForRun` — delegates to the controller's lazily
 *     constructed {@link ConnectionsService} so the SAME instance resolves the
 *     run-scoped Provider Bindings for rootgen here and for credential
 *     mint at run time.
 */

import type { JsonValue } from "takosumi-contract";
import type { Capsule } from "@takosumi/internal/deploy-control-api";
import type { DispatchRuntimeInputs, RunDiagnostic } from "@takosumi/internal/deploy-control-api";
import { providerVersionMeetsRuntimeInputFloor } from "takosumi-contract/credential-recipes";
import type { CapsuleProviderRequirement } from "takosumi-contract/capsules";
import type {
  RootProviderBinding,
  RootProviderRuntimeInputs,
  RootProviderRequirement,
} from "takosumi-rootgen";
import type { ResolvedCapsuleProviderBinding } from "../connections/mod.ts";
import { stableStringify } from "../../adapters/source/digest.ts";
import {
  OpenTofuControllerError,
  RUNTIME_INPUT_MATERIALIZER_UNAVAILABLE_REASON,
  RUNTIME_INPUTS_MATERIAL_UNUSABLE_REASON,
  RUNTIME_INPUTS_PREVIOUS_GENERATION_UNREADABLE_REASON,
  RUNTIME_INPUTS_PROFILE_MISSING_REASON,
  RUNTIME_INPUTS_PROVIDER_VERSION_UNPROVEN_REASON,
} from "./errors.ts";
import { errorMessage } from "./projection.ts";
import {
  RuntimeInputPreviousGenerationError,
  runtimeInputProviderInstanceForStorage,
  type RuntimeInputAuthority,
  type RuntimeInputMaterializer,
} from "./runtime_input_materializer.ts";
import type { RuntimeInputProviderInstanceWiring } from "./runtime_input_wiring.ts";

/**
 * Provider context for a Capsule plan. A generated child-module wrapper is
 * needed only when an explicit alias or non-secret provider configuration must
 * be represented in HCL.
 */
export interface CapsulePlanContext {
  /**
   * Canonical ProviderBinding records resolved for this Plan. Private host
   * materializers consume the same resolution that drives generated provider
   * blocks; they never re-resolve through a provider-facing API.
   */
  readonly resolvedProviderBindings: readonly ResolvedCapsuleProviderBinding[];
  /** Provider mapping derived from the resolved Provider Bindings. */
  readonly providerBindings: readonly RootProviderBinding[];
  /**
   * Non-secret provider scope metadata available to fill requested Capsule
   * inputs. The controller only applies these defaults under keys already
   * declared by InstallConfig.variableMapping; Provider Connections must not
   * invent module input schema for arbitrary OpenTofu Capsules.
   */
  readonly providerInputDefaults: Readonly<Record<string, JsonValue>>;
}

/**
 * Ports the controller injects into {@link PlanResolutionService}.
 * `resolveCapsuleProviderBindingsForRun` delegates to
 * the controller's lazily constructed {@link ConnectionsService} so the SAME
 * instance resolves the run-scoped Provider Bindings here and on the mint
 * path.
 */
export interface PlanResolutionServiceDependencies {
  readonly runtimeInputMaterializer?: Pick<RuntimeInputMaterializer, "profile" | "nonce">;
  /**
   * Run-scoped Provider Binding resolution. The controller passes the subset
   * of required providers that need Takosumi-managed credential material; other
   * providers may run without env/file injection or with explicit generic-env
   * bindings.
   * Delegates to the controller's shared {@link ConnectionsService}.
   */
  readonly resolveCapsuleProviderBindingsForRun: (
    capsule: Capsule,
    requiredProviders: readonly CapsuleProviderRequirement[],
  ) => Promise<readonly ResolvedCapsuleProviderBinding[]>;
}

/**
 * Collaborator owning provider context derivation and Cloud-only
 * materialization rejection.
 */
export class PlanResolutionService {
  readonly #runtimeInputMaterializer?: Pick<RuntimeInputMaterializer, "profile" | "nonce">;
  readonly #resolveCapsuleProviderBindingsForRun: (
    capsule: Capsule,
    requiredProviders: readonly CapsuleProviderRequirement[],
  ) => Promise<readonly ResolvedCapsuleProviderBinding[]>;

  constructor(dependencies: PlanResolutionServiceDependencies) {
    this.#runtimeInputMaterializer = dependencies.runtimeInputMaterializer;
    this.#resolveCapsuleProviderBindingsForRun =
      dependencies.resolveCapsuleProviderBindingsForRun;
  }

  /** Resolve value-free provider input wiring before root generation. */
  async prepareRuntimeInputsForPlan(
    context: PlanRuntimeInputContext,
    input: {
      readonly destroy: boolean;
      readonly rootProviderRequirements: readonly RootProviderRequirement[];
    },
  ): Promise<PlanRuntimeInputResolution | undefined> {
    const wiring = context.runtimeInputWiring;
    if (!wiring || context.runtimeInputAuthority === undefined) return undefined;
    const authority = context.runtimeInputAuthority;
    const scopeRef = context.runtimeInputScopeRef;
    const pinnedVersion = input.rootProviderRequirements.find(
      (requirement) =>
        requirement.moduleLocalName === wiring.moduleLocalName &&
        requirement.childAlias === undefined,
    )?.version;
    if (
      !providerVersionMeetsRuntimeInputFloor(
        pinnedVersion,
        wiring.minimumProviderVersion,
      )
    ) {
      return {
        diagnostic: {
          severity: "warning",
          code: RUNTIME_INPUTS_PROVIDER_VERSION_UNPROVEN_REASON,
          message:
            `run-scoped sensitive provider inputs stay inert: provider ` +
            `${wiring.moduleLocalName} needs an exact supported release for ` +
            `${wiring.minimumProviderVersion}: the same stable major at or ` +
            `above that floor, or the exact declared unstable release`,
          ...(pinnedVersion ? { detail: `pinned version ${pinnedVersion}` } : {}),
        },
      };
    }
    if (input.destroy) {
      const stateAuthority = context.destroyRuntimeInputNonceAuthority;
      if (!stateAuthority) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "destroy runtime input nonce requires an immutable Capsule state cursor",
          { reason: "destroy_runtime_input_authority_missing" },
        );
      }
      const nonce = await destroyRuntimeInputNonce({
        scopeRef,
        capsuleId: authority.capsuleId,
        providerInstance: runtimeInputProviderInstanceForStorage(wiring),
        ...stateAuthority,
      });
      return {
        rootWiring: {
          moduleLocalName: wiring.moduleLocalName,
          ...(wiring.rootAlias ? { rootAlias: wiring.rootAlias } : {}),
          nonce,
          nonceArgument: wiring.nonceArgument,
          ...(wiring.target ? { target: wiring.target } : {}),
        },
      };
    }
    const materializer = this.#runtimeInputMaterializer;
    if (!materializer) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "run-scoped sensitive provider inputs are declared but no runtime input materializer is configured",
        { reason: RUNTIME_INPUT_MATERIALIZER_UNAVAILABLE_REASON },
      );
    }
    let profile;
    try {
      profile = await materializer.profile(authority);
    } catch (error) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `run-scoped sensitive provider inputs have no manifest-gated runtime binding profile: ${errorMessage(error)}`,
        { reason: RUNTIME_INPUTS_PROFILE_MISSING_REASON },
      );
    }
    // Every materializer failure is a precondition on Capsule material, not an
    // internal fault: a raw throw here would surface as an opaque 500.
    let nonce: string;
    try {
      nonce = await materializer.nonce({
        ...authority,
        providerInstance: wiring.providerInstance,
      });
    } catch (error) {
      // A previous generation that cannot be carried forward keeps its own
      // reason: the recovery is an operator decision, not a re-plan.
      throw new OpenTofuControllerError(
        "failed_precondition",
        `run-scoped sensitive provider input material is not usable: ${errorMessage(error)}`,
        {
          reason: error instanceof RuntimeInputPreviousGenerationError
            ? RUNTIME_INPUTS_PREVIOUS_GENERATION_UNREADABLE_REASON
            : RUNTIME_INPUTS_MATERIAL_UNUSABLE_REASON,
        },
      );
    }
    return {
      descriptor: {
        contract: "takosumi.dispatch-runtime-inputs/v1",
        variableName: wiring.variableName,
        providerInstance: runtimeInputProviderInstanceForStorage(wiring),
        nonce,
        names: [...profile.names].sort(),
        profileDigest: profile.profileDigest,
      },
      rootWiring: {
        moduleLocalName: wiring.moduleLocalName,
        ...(wiring.rootAlias ? { rootAlias: wiring.rootAlias } : {}),
        nonce,
        nonceArgument: wiring.nonceArgument,
        mapArgument: wiring.mapArgument,
        ...(wiring.target ? { target: wiring.target } : {}),
      },
    };
  }

  /**
   * Derives provider aliases/configuration from the Capsule's resolved
   * explicit ProviderBindings.
   * Provider Bindings resolve through the {@link ConnectionsService} so
   * connection changes take effect on the next plan.
   */
  async resolveCapsulePlan(
    capsule: Capsule,
    providerRequirements: readonly CapsuleProviderRequirement[],
    destroyResolvedBindings?: readonly ResolvedCapsuleProviderBinding[],
  ): Promise<CapsulePlanContext> {
    // Run-scoped resolution so generated-root provider blocks come from the
    // reviewed ProviderBinding records.
    // The caller filters the full required provider set down to providers that
    // require credential material; no-credential providers remain on
    // PlanRun.requiredProviders but do not force a ProviderConnection.
    const resolved = destroyResolvedBindings ?? await this.#resolveCapsuleProviderBindingsForRun(
      capsule,
      providerRequirements,
    );
    const providerBindings = providerBindingsFromResolved(resolved);
    const providerInputDefaults = providerInputDefaultsFromResolved(resolved);
    return {
      resolvedProviderBindings: resolved,
      providerBindings,
      providerInputDefaults,
    };
  }
}

export interface DestroyRuntimeInputNonceAuthority {
  readonly currentStateVersionId: string | null;
  readonly currentStateGeneration: number;
}

/** The frozen scope and authority travel together for destroy nonce derivation. */
export type PlanRuntimeInputContext =
  | {
      readonly runtimeInputWiring?: undefined;
      readonly runtimeInputAuthority?: undefined;
      readonly runtimeInputScopeRef?: undefined;
      readonly destroyRuntimeInputNonceAuthority?: undefined;
    }
  | {
      readonly runtimeInputWiring: RuntimeInputProviderInstanceWiring;
      readonly runtimeInputAuthority: RuntimeInputAuthority;
      readonly runtimeInputScopeRef: string;
      readonly destroyRuntimeInputNonceAuthority?: DestroyRuntimeInputNonceAuthority;
    };

export interface PlanRuntimeInputResolution {
  readonly descriptor?: DispatchRuntimeInputs;
  readonly rootWiring?: ResolvedRootRuntimeInputs;
  readonly diagnostic?: RunDiagnostic;
}

const DESTROY_RUNTIME_INPUT_NONCE_DOMAIN =
  "takosumi.runtime-inputs.destroy-nonce/v1";

/** Destroy-only nonce derived from the captured Capsule StateVersion cursor. */
export async function destroyRuntimeInputNonce(input: {
  readonly scopeRef: string;
  readonly capsuleId: string;
  readonly providerInstance: string;
  readonly currentStateVersionId: string | null;
  readonly currentStateGeneration: number;
}): Promise<string> {
  const preimage = stableStringify({
    domain: DESTROY_RUNTIME_INPUT_NONCE_DOMAIN,
    workspaceId: input.scopeRef,
    capsuleId: input.capsuleId,
    providerInstance: input.providerInstance,
    currentStateVersionId: input.currentStateVersionId,
    currentStateGeneration: input.currentStateGeneration,
  });
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(preimage)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

/**
 * Run-scoped sensitive input wiring for exactly one provider instance, keyed by
 * the `(moduleLocalName, rootAlias)` tuple rootgen uses for provider identity.
 */
export interface ResolvedRootRuntimeInputs extends RootProviderRuntimeInputs {
  readonly moduleLocalName: string;
  readonly rootAlias?: string;
}

export function providerBindingsFromResolved(
  resolved: readonly ResolvedCapsuleProviderBinding[],
  runtimeInputs?: ResolvedRootRuntimeInputs,
): readonly RootProviderBinding[] {
  const providers: RootProviderBinding[] = [];
  for (const entry of resolved) {
    if (entry.alias !== undefined || entry.moduleLocalName === undefined) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        entry.alias !== undefined
          ? `deprecated ambiguous ProviderBinding alias cannot compile an exact root provider binding: ${entry.alias}`
          : `ProviderBinding ${entry.provider} must declare moduleLocalName before it can compile an exact root provider binding`,
      );
    }
    const provider = entry.provider;
    const configuration = entry.connection?.scopeHints?.providerConfig;
    providers.push({
      provider,
      moduleLocalName: entry.moduleLocalName,
      ...(entry.childAlias ? { childAlias: entry.childAlias } : {}),
      ...(entry.rootAlias ? { rootAlias: entry.rootAlias } : {}),
      ...(configuration && Object.keys(configuration).length > 0
        ? { configuration }
        : {}),
      // Only the exact declaring provider instance receives these arguments.
      // Every other provider block is left untouched.
      ...(runtimeInputs &&
      runtimeInputs.moduleLocalName === entry.moduleLocalName &&
      runtimeInputs.rootAlias === entry.rootAlias
        ? {
            runtimeInputs: {
              nonce: runtimeInputs.nonce,
              nonceArgument: runtimeInputs.nonceArgument,
              ...(runtimeInputs.target ? { target: runtimeInputs.target } : {}),
              ...(runtimeInputs.mapArgument === undefined
                ? {}
                : { mapArgument: runtimeInputs.mapArgument }),
            },
          }
        : {}),
    });
  }
  return providers;
}

function providerInputDefaultsFromResolved(
  resolved: readonly ResolvedCapsuleProviderBinding[],
): Readonly<Record<string, JsonValue>> {
  const inputs: Record<string, JsonValue> = {};
  for (const entry of resolved) {
    const connection = entry.connection;
    if (!connection) continue;
    for (const [key, value] of Object.entries(
      connection.scopeHints?.moduleInputDefaults ?? {},
    )) {
      const existing = inputs[key];
      if (existing !== undefined && !sameJsonValue(existing, value)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `provider module input default ${key} conflicts across Provider Connections`,
        );
      }
      inputs[key] = value;
    }
  }
  return inputs;
}

function sameJsonValue(left: JsonValue, right: JsonValue): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
