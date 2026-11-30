import { PUBLIC_PROVIDER_RESOLUTION_STATUSES } from "takosumi-contract/provider-resolution";
import { SOURCE_GIT_CONNECTION_KINDS } from "takosumi-contract/sources";
import {
  RUN_POLICY_LAYERS,
  RUN_POLICY_REASON_CODES,
  RUN_POLICY_REASON_LIMIT,
} from "takosumi-contract/runs";
import type { ApiEndpoint } from "./api_endpoint.ts";
import {
  endpointTag,
  mountedEndpoints,
  mountedOpenApiTags,
  ROUTE_FAMILIES,
  type RouteFamilyMountedFlags,
} from "./route_families.ts";

export type OpenApiHttpMethod =
  "delete" | "get" | "head" | "patch" | "post" | "put";

/**
 * Canonical version emitted in `info.version`. Kept in lockstep with the
 * `@takosjp/takosumi` package version declared in `package.json`.
 * Bump this when the service publishes a new minor/major release.
 */
export const TAKOSUMI_OPENAPI_VERSION = "2.0.0" as const;

export interface OpenApiServer {
  readonly url: string;
  readonly description?: string;
}

export interface OpenApiDocument {
  readonly openapi: "3.1.0";
  readonly info: {
    readonly title: string;
    readonly version: string;
    readonly description: string;
  };
  readonly servers: readonly OpenApiServer[];
  readonly paths: Record<string, OpenApiPathItem>;
  readonly components: {
    readonly securitySchemes: Record<string, Record<string, unknown>>;
    readonly schemas: Record<string, Record<string, unknown>>;
  };
  readonly [extension: `x-${string}`]: unknown;
}

type OpenApiSchema = Record<string, unknown> & {
  readonly properties?: Record<string, OpenApiSchema>;
};

export type OpenApiPathItem = Partial<
  Record<OpenApiHttpMethod, OpenApiOperation>
>;

export interface OpenApiOperation {
  readonly operationId: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly deprecated?: boolean;
  readonly security?: readonly Record<string, readonly string[]>[];
  readonly parameters?: readonly Record<string, unknown>[];
  readonly requestBody?: Record<string, unknown>;
  readonly responses: Record<string, Record<string, unknown>>;
  readonly [extension: `x-${string}`]: unknown;
}

export interface CreateTakosumiOpenApiDocumentOptions {
  /** Host-supplied inventory for the Accounts control surface mounted beside Core. */
  readonly publicSessionControlEndpoints?: readonly PublicSessionOpenApiEndpoint[];
  readonly deployControlInternalRoutesMounted?: boolean;
  readonly readinessRoutesMounted?: boolean;
  /**
   * Mounted when `registerMetricsRoutes` is enabled on `takosumi-api`
   * (typically when `TAKOSUMI_METRICS_SCRAPE_TOKEN` is configured). Surfaces
   * the Prometheus exposition `/metrics` endpoint in the OpenAPI document.
   */
  readonly metricsRoutesMounted?: boolean;
  /**
   * Mounted by default on `takosumi-api` as reference process route
   * inventory. Public deploy API docs remain the source of truth for
   * OpenTofu plan/apply/destroy contract semantics.
   */
  readonly openApiRouteMounted?: boolean;
  /**
   * Optional list of `servers[]` entries. Defaults to a single relative
   * `{ url: "/" }` so clients can resolve against the host they fetched the
   * document from. Operators that publish the document to an SDK pipeline
   * can pass concrete `https://service.example.com` URLs.
   */
  readonly servers?: readonly OpenApiServer[];
}

export interface PublicSessionOpenApiEndpoint {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly summary: string;
  readonly auth: "account-session";
  readonly queryParameters?: readonly Record<string, unknown>[];
}

export function createTakosumiOpenApiDocument(
  options: CreateTakosumiOpenApiDocumentOptions = {},
): OpenApiDocument {
  const servers: readonly OpenApiServer[] =
    options.servers && options.servers.length > 0
      ? options.servers
      : [{ url: "/", description: "Relative to the service host" }];
  const document: OpenApiDocument = {
    openapi: "3.1.0",
    info: {
      title: "Takosumi process route inventory",
      version: TAKOSUMI_OPENAPI_VERSION,
      description:
        "Dependency-free OpenAPI-ish inventory for mounted Takosumi process route families. Host-internal /internal/v1 callback seams are omitted even when mounted; external integrations should use the documented /api/v1 surface.",
    },
    servers,
    "x-takos-service": "takosumi",
    paths: buildPaths(),
    components: {
      securitySchemes: {
        internalService: {
          type: "apiKey",
          in: "header",
          name: "x-takos-internal-signature",
          description: "Signed internal service request headers.",
        },
        metricsBearer: {
          type: "http",
          scheme: "bearer",
          description:
            "Prometheus scrape bearer from TAKOSUMI_METRICS_SCRAPE_TOKEN. Required for the Prometheus exposition `/metrics` endpoint.",
        },
        deployControlBearer: {
          type: "http",
          scheme: "bearer",
          description:
            "DeployControl bearer from TAKOSUMI_DEPLOY_CONTROL_TOKEN for OpenTofu plan/apply/destroy routes.",
        },
        inventoryBearer: {
          type: "http",
          scheme: "bearer",
          description:
            "Operator inventory bearer used to fetch /capabilities and /openapi.json process inventories.",
        },
      },
      schemas: createSchemas(),
    },
  };
  const mounted = filterMountedRouteFamilies(document, options);
  const sessionEndpoints = options.publicSessionControlEndpoints;
  if (!sessionEndpoints) return mounted;
  const paths = { ...mounted.paths };
  for (const endpoint of sessionEndpoints) {
    const method = endpoint.method.toLowerCase() as OpenApiHttpMethod;
    const path = toOpenApiPath(endpoint.path);
    if (!path.startsWith("/api/v1/") || paths[path]?.[method]) {
      throw new TypeError("Invalid or duplicate public session endpoint");
    }
    paths[path] = { ...paths[path], [method]: {
      operationId: `account_${endpoint.method.toLowerCase()}_${path.replace(/[^a-zA-Z0-9]+/gu, "_")}`,
      summary: endpoint.summary,
      tags: ["accountsControl"],
      security: [{ accountSession: [] }, { accountsBearer: [] }],
      parameters: [
        ...[...path.matchAll(/\{([^}]+)\}/gu)].map((match) => ({ name: match[1], in: "path", required: true, schema: { type: "string" } })),
        ...(endpoint.queryParameters ?? []),
      ],
      responses: { "200": { description: "Successful operation; response shape is documented in the public API reference." }, default: { description: "Standard error envelope (error.code, error.message, error.requestId)." } },
      "x-takos-auth": "account-session",
    } };
  }
  return {
    ...mounted,
    paths,
    "x-takos-public-session-endpoint-count": sessionEndpoints.length,
    components: { ...mounted.components, securitySchemes: {
      ...mounted.components.securitySchemes,
      accountSession: { type: "apiKey", in: "cookie", name: "takosumi_session" },
      accountsBearer: { type: "http", scheme: "bearer", description: "Accounts PAT or app-bound OAuth token; token scopes intersect live app access." },
    } },
  };
}

function filterMountedRouteFamilies(
  document: OpenApiDocument,
  options: CreateTakosumiOpenApiDocumentOptions,
): OpenApiDocument {
  const mountedTags = mountedOpenApiTags(options);
  const paths = Object.fromEntries(
    Object.entries(document.paths)
      .map(([path, item]) => {
        const filtered = Object.fromEntries(
          Object.entries(item).filter(([, operation]) =>
            operation.tags.some((tag) => mountedTags.has(tag)),
          ),
        ) as OpenApiPathItem;
        return [path, filtered] as const;
      })
      .filter(([, item]) => Object.keys(item).length > 0),
  );
  return {
    ...document,
    "x-takos-mounted-route-families": [...mountedTags].sort(),
    paths,
    components: {
      ...document.components,
      schemas: filterReferencedSchemas(
        narrowApiEndpointAuthEnum(document.components.schemas, paths),
        paths,
      ),
    },
  };
}

function narrowApiEndpointAuthEnum(
  schemas: Record<string, OpenApiSchema>,
  paths: Record<string, OpenApiPathItem>,
): Record<string, OpenApiSchema> {
  const authValues = new Set<string>();
  for (const item of Object.values(paths)) {
    for (const operation of Object.values(item)) {
      const auth = operation["x-takos-auth"];
      if (typeof auth === "string") authValues.add(auth);
    }
  }
  const endpoint = schemas.ApiEndpointDescription;
  const auth = endpoint?.properties?.auth;
  if (!endpoint || !auth || authValues.size === 0) return schemas;
  return {
    ...schemas,
    ApiEndpointDescription: {
      ...endpoint,
      properties: {
        ...endpoint.properties,
        auth: {
          ...auth,
          enum: [...authValues].sort(),
        },
      },
    },
  };
}

function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
}

/**
 * Maps each {@link ApiEndpoint} to its owning family `id` (used for the primary
 * OpenAPI tag fallback and the `x-takos-mounted-path` extension which the
 * original document set only on the deployControl-internal + artifact families).
 */
function endpointFamilyIndex(): Map<ApiEndpoint, string> {
  const index = new Map<ApiEndpoint, string>();
  for (const family of ROUTE_FAMILIES) {
    for (const endpoint of family.endpoints) index.set(endpoint, family.id);
  }
  return index;
}

/**
 * Families that historically surfaced an `x-takos-mounted-path` extension on
 * each operation. Preserved verbatim to keep the document byte-shape stable.
 */
const MOUNTED_PATH_FAMILIES = new Set(["deployControl-internal", "artifact"]);

/**
 * Derives the full OpenAPI `paths` object from the single-source endpoint
 * descriptors (always-mounted process endpoints + every family). The result is
 * later filtered down to the mounted families by {@link filterMountedRouteFamilies}.
 */
function buildPaths(): Record<string, OpenApiPathItem> {
  const familyIndex = endpointFamilyIndex();
  const paths: Record<string, OpenApiPathItem> = {};
  // All endpoints (process + every family); filtering by mounted tags happens
  // afterwards so the schema-reference pruning sees the full surface.
  const allFlags = Object.fromEntries(
    ROUTE_FAMILIES.map((family) => [family.flag, true]),
  ) as RouteFamilyMountedFlags;
  for (const endpoint of mountedEndpoints(allFlags)) {
    const openApiPath = toOpenApiPath(endpoint.path);
    const method = endpoint.method.toLowerCase() as OpenApiHttpMethod;
    const familyId = familyIndex.get(endpoint) ?? "process";
    const item = paths[openApiPath] ?? {};
    paths[openApiPath] = {
      ...item,
      [method]: endpointOperation(endpoint, familyId),
    };
  }
  return paths;
}

function endpointOperation(
  endpoint: ApiEndpoint,
  familyId: string,
): OpenApiOperation {
  if (endpoint.openapi.customOperation) {
    // The descriptor stays the single source of `operationId` + `summary`; the
    // custom operation supplies only the non-JSON response shape and security.
    return {
      operationId: endpoint.operationId,
      summary: endpoint.summary,
      ...endpoint.openapi.customOperation,
    } as unknown as OpenApiOperation;
  }
  return operation({
    operationId: endpoint.operationId,
    summary: endpoint.summary,
    tag: endpointTag(endpoint, familyId),
    auth: endpoint.auth,
    okSchema: endpoint.openapi.okSchema,
    okStatus: endpoint.openapi.okStatus,
    alternateOkStatuses: endpoint.openapi.alternateOkStatuses,
    requestSchema: endpoint.openapi.requestSchema,
    requestBody: endpoint.openapi.requestBody,
    query: endpoint.openapi.query,
    pathParams: endpoint.openapi.pathParams,
    ...(endpoint.openapi.retired ? { retired: true as const } : {}),
    mountedPath: MOUNTED_PATH_FAMILIES.has(familyId)
      ? endpoint.path
      : undefined,
  });
}

function operation(input: {
  readonly operationId: string;
  readonly summary: string;
  readonly tag: string;
  readonly auth:
    | "none"
    | "inventory-bearer"
    | "deploy-control-token"
    | "internal-service"
    | "metrics-scrape";
  readonly okSchema: string;
  readonly okStatus?: "200" | "201" | "202" | "204";
  readonly alternateOkStatuses?: readonly ("200" | "201" | "202")[];
  readonly requestSchema?: string;
  readonly requestBody?: Record<string, unknown>;
  readonly query?: readonly string[];
  readonly pathParams?: readonly string[];
  readonly retired?: true;
  readonly mountedPath?: string;
}): OpenApiOperation {
  const op: OpenApiOperation = {
    operationId: input.operationId,
    summary: input.summary,
    tags: [input.tag],
    ...(input.retired ? { deprecated: true } : {}),
    ...(input.auth === "none"
      ? {}
      : { security: securityRequirements(input.auth) }),
    ...parameters(input),
    ...(input.requestBody
      ? { requestBody: input.requestBody }
      : input.requestSchema
        ? { requestBody: jsonRequestBody(input.requestSchema) }
        : {}),
    responses: {
      ...(input.retired
        ? { "410": errorResponse() }
        : {
            [input.okStatus ?? "200"]:
              input.okStatus === "204"
                ? { description: "No content" }
                : jsonResponse(input.okSchema),
            ...Object.fromEntries(
              (input.alternateOkStatuses ?? []).map((status) => [
                status,
                jsonResponse(input.okSchema),
              ]),
            ),
          }),
      ...(input.auth === "none" ? {} : { "401": errorResponse() }),
      ...(input.tag === "interfaces" ? { "503": errorResponse() } : {}),
      ...(input.auth === "internal-service" ? { "403": errorResponse() } : {}),
      ...(input.requestSchema || input.requestBody
        ? { "400": errorResponse() }
        : {}),
      ...(input.tag === "deployControl-internal"
        ? {
            "403": errorResponse(),
            "404": errorResponse(),
            "409": errorResponse(),
            "413": errorResponse(),
            "500": errorResponse(),
            "501": errorResponse(),
          }
        : {}),
    },
    "x-takos-auth": input.auth,
    ...(input.mountedPath ? { "x-takos-mounted-path": input.mountedPath } : {}),
  };
  return op;
}

function securityRequirements(
  auth:
    | "actor"
    | "inventory-bearer"
    | "deploy-control-token"
    | "internal-service"
    | "metrics-scrape",
): readonly Record<string, readonly string[]>[] {
  if (auth === "inventory-bearer") return [{ inventoryBearer: [] }];
  if (auth === "deploy-control-token") return [{ deployControlBearer: [] }];
  if (auth === "metrics-scrape") return [{ metricsBearer: [] }];
  return [{ internalService: [] }];
}

function parameters(input: {
  readonly query?: readonly string[];
  readonly pathParams?: readonly string[];
}): { readonly parameters?: readonly Record<string, unknown>[] } {
  const result = [
    ...(input.pathParams ?? []).map(pathParameter),
    ...(input.query ?? []).map(queryParameter),
  ];
  return result.length > 0 ? { parameters: result } : {};
}

function pathParameter(name: string): Record<string, unknown> {
  return {
    name,
    in: "path",
    required: true,
    schema: { type: "string" },
  };
}

function queryParameter(name: string): Record<string, unknown> {
  return {
    name,
    in: "query",
    required: false,
    schema: { type: "string" },
  };
}

function jsonRequestBody(schemaName: string): Record<string, unknown> {
  return {
    required: true,
    content: {
      "application/json": {
        schema: ref(schemaName),
      },
    },
  };
}

function jsonResponse(schemaName: string): Record<string, unknown> {
  return {
    description: "JSON response",
    content: {
      "application/json": {
        schema: ref(schemaName),
      },
    },
  };
}

function errorResponse(): Record<string, unknown> {
  return jsonResponse("ErrorResponse");
}

function ref(schemaName: string): Record<string, string> {
  return { $ref: `#/components/schemas/${schemaName}` };
}

function filterReferencedSchemas(
  schemas: Record<string, Record<string, unknown>>,
  paths: Record<string, OpenApiPathItem>,
): Record<string, Record<string, unknown>> {
  const referenced = new Set<string>();
  collectSchemaRefs(paths, referenced);
  const queue = [...referenced];
  for (let i = 0; i < queue.length; i += 1) {
    const before = referenced.size;
    const schemaName = queue[i];
    const schema = schemas[schemaName];
    if (schema) collectSchemaRefs(schema, referenced);
    if (referenced.size > before) {
      for (const name of referenced) {
        if (!queue.includes(name)) queue.push(name);
      }
    }
  }
  return Object.fromEntries(
    [...referenced].sort().flatMap((schemaName) => {
      const schema = schemas[schemaName];
      return schema ? [[schemaName, schema] as const] : [];
    }),
  );
}

function collectSchemaRefs(value: unknown, output: Set<string>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectSchemaRefs(item, output);
    return;
  }
  const record = value as Record<string, unknown>;
  const maybeRef = record["$ref"];
  if (typeof maybeRef === "string") {
    const prefix = "#/components/schemas/";
    if (maybeRef.startsWith(prefix)) {
      output.add(maybeRef.slice(prefix.length));
    }
  }
  for (const item of Object.values(record)) collectSchemaRefs(item, output);
}

/**
 * Open JSON object schema (`{ type: "object", additionalProperties: true }`)
 * shared by several fragments. Hoisted to module scope so the per-domain
 * fragment functions below can reuse the identical shape.
 */
const jsonObject = {
  type: "object",
  additionalProperties: true,
};

function policySchemas(): Record<string, Record<string, unknown>> {
  const scopeScalar = {
    oneOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
  };
  return {
    ScopeBoundaryDimension: {
      type: "object",
      required: ["selector", "allowedValues"],
      properties: {
        selector: {
          type: "string",
          minLength: 1,
          maxLength: 512,
          pattern: "^/",
          description:
            "RFC 6901 JSON Pointer relative to the resource before/after value.",
        },
        allowedValues: {
          type: "array",
          maxItems: 256,
          items: scopeScalar,
        },
      },
      additionalProperties: false,
    },
    ScopeBoundaryRule: {
      type: "object",
      required: ["resourceTypePattern", "dimensions"],
      properties: {
        resourceTypePattern: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^[A-Za-z0-9_*?.:-]+$",
          description: "OpenTofu resource type glob supporting * and ?.",
        },
        dimensions: {
          type: "object",
          maxProperties: 32,
          additionalProperties: ref("ScopeBoundaryDimension"),
        },
      },
      additionalProperties: false,
    },
    ScopeBoundaryPolicy: {
      type: "object",
      required: ["rules"],
      properties: {
        mode: { enum: ["permissive", "strict"] },
        rules: {
          type: "array",
          maxItems: 64,
          items: ref("ScopeBoundaryRule"),
        },
      },
      additionalProperties: false,
    },
    PolicyConfig: {
      type: "object",
      properties: {
        allowedProviders: { type: "array", items: { type: "string" } },
        allowedResourceTypes: {
          type: "array",
          items: { type: "string" },
        },
        allowedDataSourceTypes: {
          type: "array",
          items: { type: "string" },
        },
        allowedProvisionerTypes: {
          type: "array",
          items: { type: "string" },
        },
        destructiveChanges: {
          type: "object",
          required: ["requireExplicitConfirmation"],
          properties: { requireExplicitConfirmation: { type: "boolean" } },
          additionalProperties: false,
        },
        providerLockfile: {
          type: "object",
          required: ["requireDigest"],
          properties: { requireDigest: { type: "boolean" } },
          additionalProperties: false,
        },
        providerInstallation: {
          type: "object",
          required: ["requireMirror"],
          properties: { requireMirror: { type: "boolean" } },
          additionalProperties: false,
        },
        providerCredentials: {
          type: "object",
          properties: {
            requiredProviders: {
              type: "array",
              items: { type: "string" },
            },
            allowedConnectionIds: {
              type: "array",
              items: { type: "string" },
            },
            forbiddenConnectionIds: {
              type: "array",
              items: { type: "string" },
            },
            allowedConnectionScopes: {
              type: "array",
              uniqueItems: true,
              items: { enum: ["operator", "workspace"] },
            },
            allowedCredentialRecipes: {
              type: "array",
              uniqueItems: true,
              items: {
                type: "object",
                required: ["id", "authMode"],
                properties: {
                  id: { type: "string", minLength: 1 },
                  authMode: { type: "string", minLength: 1 },
                },
                additionalProperties: false,
              },
            },
            requiredCredentialCapabilities: {
              type: "array",
              maxItems: 64,
              uniqueItems: true,
              items: {
                type: "string",
                minLength: 1,
                maxLength: 128,
                pattern: "^[a-z0-9][a-z0-9._-]{0,127}$",
              },
            },
            requireTemporary: { type: "boolean" },
            requireTtlEnforced: { type: "boolean" },
          },
          additionalProperties: false,
        },
        lifecycleActions: {
          type: "object",
          required: ["allowedExecutors", "allowedRunnerCapabilities"],
          properties: {
            allowedExecutors: {
              type: "array",
              items: { enum: ["runner", "operator"] },
            },
            allowedRunnerCapabilities: {
              type: "array",
              items: { type: "string" },
            },
            allowProviderCredentials: { type: "boolean" },
          },
          additionalProperties: false,
        },
        repositoryInstallUx: {
          type: "object",
          required: ["allowedInterfacePermissions"],
          properties: {
            allowedRequirementKinds: {
              type: "array",
              uniqueItems: true,
              items: {
                enum: [
                  "secret.generated",
                  "http.endpoint",
                  "identity.oidc",
                  "interface.consume",
                ],
              },
            },
            allowedOidcScopes: {
              type: "array",
              minItems: 1,
              maxItems: 16,
              uniqueItems: true,
              items: {
                type: "string",
                minLength: 1,
                maxLength: 128,
                pattern: "^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$",
              },
            },
            allowedInterfacePermissions: {
              type: "array",
              uniqueItems: true,
              items: { type: "string", minLength: 1, maxLength: 256 },
            },
            allowedInterfaceDeliveryTypes: {
              type: "array",
              uniqueItems: true,
              items: { type: "string", minLength: 1, maxLength: 128 },
            },
            allowedInterfaceBindingProfiles: {
              type: "array",
              items: {
                type: "object",
                required: ["permissions", "deliveryType"],
                properties: {
                  permissions: {
                    type: "array",
                    minItems: 1,
                    uniqueItems: true,
                    items: { type: "string", minLength: 1, maxLength: 256 },
                  },
                  deliveryType: {
                    type: "string",
                    minLength: 1,
                    maxLength: 128,
                  },
                },
                additionalProperties: false,
              },
            },
            requiredManifestApiVersion: {
              enum: [
                "takosumi.com/v2",
                "takosumi.com/v2.1",
                "takosumi.com/v2.2",
                "takosumi.com/v2.3",
                "takosumi.com/v2.4",
                "takosumi.com/v2.5",
                "takosumi.com/v2.6",
              ],
            },
          },
          additionalProperties: false,
        },
        scopeBoundary: ref("ScopeBoundaryPolicy"),
        quota: {
          type: "object",
          additionalProperties: { type: "number", minimum: 0 },
        },
      },
      additionalProperties: false,
    },
  };
}

/**
 * Composes the OpenAPI `components.schemas` map from cohesive per-domain
 * fragment functions. The order of fragments is cosmetic only —
 * {@link filterReferencedSchemas} re-sorts schema names before emission, so the
 * produced document is byte-identical regardless of fragment order.
 */
function createSchemas(): Record<string, Record<string, unknown>> {
  return {
    ...processSchemas(),
    ...policySchemas(),
    ...interfaceSchemas(),
    ...runnerSchemas(),
    ...capsuleAndInstallConfigSchemas(),
    ...capsuleSchemas(),
    ...providerConnectionAndRecipeSchemas(),
    ...providerResolutionSchemas(),
    ...outputSchemas(),
    ...connectionSchemas(),
    ...sourceSchemas(),
    ...responseSchemas(),
    ...billingSchemas(),
    ...workspaceProjectAndCapsuleRequestSchemas(),
    ...runSchemas(),
    ...approvalSchemas(),
    ...activitySchemas(),
    ...backupSchemas(),
    ...errorSchemas(),
  };
}

/** Shared runtime Interface and InterfaceBinding HTTP contract. */
function interfaceSchemas(): Record<string, Record<string, unknown>> {
  const labels = {
    type: "object",
    maxProperties: 64,
    additionalProperties: { type: "string" },
  };
  const interfaceCondition = {
    type: "object",
    required: ["type", "status"],
    properties: {
      type: { type: "string" },
      status: { enum: ["true", "false", "unknown"] },
      reason: { type: "string" },
      message: { type: "string" },
      observedGeneration: { type: "integer", minimum: 0 },
      lastTransitionAt: { type: "string", format: "date-time" },
    },
    additionalProperties: false,
  };
  return {
    InterfaceOwnerRef: {
      type: "object",
      required: ["kind", "id"],
      properties: {
        kind: { enum: ["Workspace", "Capsule"] },
        id: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
    InterfaceLiteralInput: {
      type: "object",
      required: ["source", "value"],
      properties: { source: { const: "literal" }, value: {} },
      additionalProperties: false,
    },
    InterfaceCapsuleOutputInput: {
      type: "object",
      required: ["source", "capsuleId", "outputName"],
      properties: {
        source: { const: "capsule_output" },
        capsuleId: { type: "string", minLength: 1 },
        outputName: { type: "string", minLength: 1 },
        pointer: { type: "string", pattern: "^(|/)" },
      },
      additionalProperties: false,
    },
    InterfaceInput: {
      oneOf: [
        ref("InterfaceLiteralInput"),
        ref("InterfaceCapsuleOutputInput"),
      ],
    },
    CapsuleInterfaceBlueprintCapsuleOutputInput: {
      type: "object",
      required: ["source", "outputName"],
      properties: {
        source: { const: "capsule_output" },
        outputName: { type: "string", minLength: 1 },
        pointer: { type: "string", pattern: "^(|/)" },
      },
      additionalProperties: false,
    },
    CapsuleInterfaceBlueprintInput: {
      oneOf: [
        ref("InterfaceLiteralInput"),
        ref("CapsuleInterfaceBlueprintCapsuleOutputInput"),
      ],
    },
    CapsuleInterfaceBlueprintSpec: {
      type: "object",
      required: ["type", "version", "document", "access"],
      properties: {
        type: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^\\S+$",
        },
        version: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^\\S+$",
        },
        document: {},
        documentSchema: { type: "object", additionalProperties: true },
        inputs: {
          type: "object",
          maxProperties: 64,
          additionalProperties: ref("CapsuleInterfaceBlueprintInput"),
        },
        access: ref("InterfaceAccess"),
      },
      additionalProperties: false,
    },
    CapsuleInterfaceBindingProposal: {
      type: "object",
      required: ["key", "permissions", "delivery"],
      properties: {
        key: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^\\S+$",
        },
        subjectRef: ref("InterfaceSubjectRef"),
        subject: {
          type: "object",
          required: ["source"],
          properties: {
            source: { enum: ["installing_principal"] },
          },
          additionalProperties: false,
        },
        permissions: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            not: { const: "admin" },
          },
        },
        delivery: ref("InterfaceBindingDelivery"),
      },
      oneOf: [{ required: ["subjectRef"] }, { required: ["subject"] }],
      additionalProperties: false,
    },
    CapsuleInterfaceBlueprint: {
      type: "object",
      required: ["key", "name", "spec"],
      properties: {
        key: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^\\S+$",
        },
        name: {
          type: "string",
          pattern: "^[A-Za-z][A-Za-z0-9_.-]{0,127}$",
        },
        labels,
        spec: ref("CapsuleInterfaceBlueprintSpec"),
        bindings: {
          type: "array",
          maxItems: 64,
          items: ref("CapsuleInterfaceBindingProposal"),
        },
      },
      additionalProperties: false,
    },
    InterfaceAccess: {
      type: "object",
      required: ["visibility"],
      properties: {
        visibility: { enum: ["private", "workspace", "public"] },
        policyRef: { type: "string", minLength: 1 },
        resourceUriInput: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
    InterfaceSpec: {
      type: "object",
      required: ["type", "version", "document", "access"],
      properties: {
        type: { type: "string", minLength: 1 },
        version: { type: "string", minLength: 1 },
        document: {},
        documentSchema: { type: "object", additionalProperties: true },
        inputs: {
          type: "object",
          maxProperties: 64,
          additionalProperties: ref("InterfaceInput"),
        },
        access: ref("InterfaceAccess"),
      },
      additionalProperties: false,
    },
    InterfaceMetadata: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "name",
        "ownerRef",
        "generation",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        name: { type: "string" },
        ownerRef: ref("InterfaceOwnerRef"),
        generation: { type: "integer", minimum: 1 },
        labels,
        createdUnder: { enum: ["app", "workspace", "operator"] },
        materializedFrom: {
          oneOf: [
            {
              type: "object",
              required: ["source", "key"],
              properties: {
                source: { const: "capsule_blueprint" },
                key: { type: "string", minLength: 1 },
              },
              additionalProperties: false,
            },
            {
              type: "object",
              required: ["source", "descriptorName", "descriptorVersion"],
              properties: {
                source: { const: "portable_iac" },
                descriptorName: { type: "string", minLength: 1 },
                descriptorVersion: { type: "string", minLength: 1 },
              },
              additionalProperties: false,
            },
          ],
        },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    InterfaceStatus: {
      type: "object",
      required: ["phase", "observedGeneration", "resolvedRevision"],
      properties: {
        phase: {
          enum: [
            "Pending",
            "Resolved",
            "NotReady",
            "Unknown",
            "Terminating",
            "Retired",
          ],
        },
        observedGeneration: { type: "integer", minimum: 0 },
        resolvedRevision: { type: "integer", minimum: 0 },
        resolvedInputs: { type: "object", additionalProperties: true },
        resourceUri: { type: "string", format: "uri" },
        provenance: { type: "object", additionalProperties: true },
        conditions: { type: "array", items: interfaceCondition },
      },
      additionalProperties: false,
    },
    Interface: {
      type: "object",
      required: ["apiVersion", "kind", "metadata", "spec", "status"],
      properties: {
        apiVersion: { const: "takosumi.dev/v1alpha1" },
        kind: { const: "Interface" },
        metadata: ref("InterfaceMetadata"),
        spec: ref("InterfaceSpec"),
        status: ref("InterfaceStatus"),
      },
      additionalProperties: false,
    },
    CreateInterfaceRequest: {
      type: "object",
      required: ["workspaceId", "name", "ownerRef", "spec"],
      properties: {
        workspaceId: { type: "string", minLength: 1 },
        name: { type: "string", minLength: 1 },
        ownerRef: ref("InterfaceOwnerRef"),
        labels,
        spec: ref("InterfaceSpec"),
      },
      additionalProperties: false,
    },
    UpdateInterfaceRequest: {
      type: "object",
      minProperties: 1,
      properties: {
        name: { type: "string", minLength: 1 },
        labels,
        spec: ref("InterfaceSpec"),
      },
      additionalProperties: false,
    },
    ReportInterfaceStatusRequest: {
      type: "object",
      required: ["conditions"],
      properties: {
        conditions: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: interfaceCondition,
        },
      },
      additionalProperties: false,
    },
    ListInterfacesResponse: {
      type: "object",
      required: ["interfaces"],
      properties: {
        interfaces: { type: "array", items: ref("Interface") },
        nextCursor: { type: "string" },
      },
      additionalProperties: false,
    },
    InterfaceSubjectRef: {
      type: "object",
      required: ["kind", "id"],
      properties: {
        kind: {
          enum: ["Principal", "ServiceAccount", "Capsule"],
        },
        id: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
    InterfaceBindingDelivery: {
      type: "object",
      required: ["type"],
      properties: {
        type: { type: "string", minLength: 1 },
        credentialRef: {
          type: "string",
          minLength: 3,
          maxLength: 256,
          pattern: "^(secret|credential)[/:][A-Za-z0-9][A-Za-z0-9._:/-]*$",
        },
        options: { type: "object", additionalProperties: true },
      },
      additionalProperties: false,
    },
    InterfaceBindingSpec: {
      type: "object",
      required: ["interfaceId", "subjectRef", "permissions", "delivery"],
      properties: {
        interfaceId: { type: "string" },
        subjectRef: ref("InterfaceSubjectRef"),
        permissions: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string" },
        },
        delivery: ref("InterfaceBindingDelivery"),
      },
      additionalProperties: false,
    },
    InterfaceBindingStatus: {
      type: "object",
      required: ["phase", "observedInterfaceRevision"],
      properties: {
        phase: { enum: ["Pending", "Ready", "NotReady", "Revoked"] },
        observedInterfaceRevision: { type: "integer", minimum: 0 },
        conditions: { type: "array", items: interfaceCondition },
      },
      additionalProperties: false,
    },
    InterfaceBinding: {
      type: "object",
      required: ["apiVersion", "kind", "metadata", "spec", "status"],
      properties: {
        apiVersion: { const: "takosumi.dev/v1alpha1" },
        kind: { const: "InterfaceBinding" },
        metadata: {
          type: "object",
          required: [
            "id",
            "workspaceId",
            "generation",
            "createdAt",
            "updatedAt",
          ],
          properties: {
            id: { type: "string" },
            workspaceId: { type: "string" },
            generation: { type: "integer", minimum: 1 },
            createdUnder: { enum: ["app", "workspace", "operator"] },
            materializedFrom: {
              oneOf: [
                {
                  type: "object",
                  required: ["source", "interfaceKey", "key"],
                  properties: {
                    source: { const: "capsule_blueprint" },
                    interfaceKey: { type: "string", minLength: 1 },
                    key: { type: "string", minLength: 1 },
                  },
                  additionalProperties: false,
                },
                {
                  type: "object",
                  required: [
                    "source",
                    "capsuleId",
                    "requirementKey",
                    "interfaceType",
                    "interfaceVersion",
                  ],
                  properties: {
                    source: { const: "capsule_required_interface" },
                    capsuleId: { type: "string", minLength: 1 },
                    requirementKey: { type: "string", minLength: 1 },
                    interfaceType: { type: "string", minLength: 1 },
                    interfaceVersion: { type: "string", minLength: 1 },
                    linkId: { type: "string", minLength: 1 },
                  },
                  additionalProperties: false,
                },
              ],
            },
            createdAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
          },
          additionalProperties: false,
        },
        spec: ref("InterfaceBindingSpec"),
        status: ref("InterfaceBindingStatus"),
      },
      additionalProperties: false,
    },
    CreateInterfaceBindingRequest: {
      type: "object",
      required: ["subjectRef", "permissions", "delivery"],
      properties: {
        subjectRef: ref("InterfaceSubjectRef"),
        permissions: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string" },
        },
        delivery: ref("InterfaceBindingDelivery"),
      },
      additionalProperties: false,
    },
    IssueInterfaceTokenRequest: {
      type: "object",
      required: ["permission"],
      properties: {
        permission: { type: "string", minLength: 1, maxLength: 256 },
        dataScope: { const: "app-shared.v1" },
      },
      additionalProperties: false,
    },
    IssueInterfaceTokenResponse: {
      type: "object",
      required: [
        "access_token",
        "token_type",
        "expires_in",
        "expires_at",
        "scope",
        "resource",
      ],
      properties: {
        access_token: { type: "string", minLength: 1 },
        token_use: { const: "interface_app_data" },
        token_type: { const: "Bearer" },
        expires_in: { type: "integer", minimum: 1, maximum: 60 },
        expires_at: { type: "string", format: "date-time" },
        scope: { type: "string", minLength: 1 },
        resource: { type: "string", format: "uri" },
      },
      additionalProperties: false,
    },
    ListInterfaceBindingsResponse: {
      type: "object",
      required: ["bindings"],
      properties: {
        bindings: { type: "array", items: ref("InterfaceBinding") },
      },
      additionalProperties: false,
    },
    InterfaceLink: {
      type: "object",
      required: [
        "id",
        "generation",
        "consumerCapsuleId",
        "requirementKey",
        "interface",
        "requestedPermissions",
        "approvedPermissions",
        "deliveryType",
        "providerInterfaceId",
        "providerCapsuleId",
        "state",
        "selection",
        "requestedBy",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string", minLength: 1 },
        generation: { type: "integer", minimum: 1 },
        consumerCapsuleId: { type: "string", minLength: 1 },
        requirementKey: { type: "string", minLength: 1 },
        interface: {
          type: "object",
          required: ["type", "version"],
          properties: {
            type: { type: "string", minLength: 1 },
            version: { type: "string", minLength: 1 },
          },
          additionalProperties: false,
        },
        requestedPermissions: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
        },
        approvedPermissions: {
          type: "array",
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
        },
        deliveryType: { type: "string", minLength: 1 },
        providerInterfaceId: { type: "string", minLength: 1 },
        providerCapsuleId: { type: "string", minLength: 1 },
        state: { enum: ["pending_approval", "active", "declined", "revoked"] },
        selection: { enum: ["explicit", "auto_single"] },
        approval: {
          type: "object",
          required: ["kind", "approvedBy", "approvedAt"],
          properties: {
            kind: { enum: ["requester_manages_provider", "provider_approved"] },
            approvedBy: { type: "string", minLength: 1 },
            approvedAt: { type: "string", format: "date-time" },
            appDataAuthority: { type: "object", required: ["contract", "providerOwnershipEpoch"],
              properties: { contract: { const: "takosumi.interface-app-data/v1" },
                providerOwnershipEpoch: { type: "integer", minimum: 0 } }, additionalProperties: false },
          },
          additionalProperties: false,
        },
        revoked: {
          type: "object",
          required: ["revokedBy", "revokedAt"],
          properties: {
            revokedBy: { type: "string", minLength: 1 },
            revokedAt: { type: "string", format: "date-time" },
            reason: { type: "string" },
          },
          additionalProperties: false,
        },
        declined: {
          type: "object",
          required: ["declinedBy", "declinedAt"],
          properties: {
            declinedBy: { type: "string", minLength: 1 },
            declinedAt: { type: "string", format: "date-time" },
          },
          additionalProperties: false,
        },
        requestedBy: { type: "string", minLength: 1 },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    InterfaceLinkResponse: {
      type: "object",
      required: ["link"],
      properties: { link: ref("InterfaceLink") },
      additionalProperties: false,
    },
    ListInterfaceLinkCandidatesResponse: {
      type: "object",
      required: ["candidates", "generation", "requirementFingerprint"],
      properties: {
        candidates: {
          type: "array",
          items: {
            type: "object",
            required: [
              "interfaceId",
              "providerCapsuleId",
              "providerCapsuleName",
              "interfaceName",
            ],
            properties: {
              interfaceId: { type: "string", minLength: 1 },
              providerCapsuleId: { type: "string", minLength: 1 },
              providerCapsuleName: { type: "string", minLength: 1 },
              interfaceName: { type: "string", minLength: 1 },
            },
            additionalProperties: false,
          },
        },
        generation: { type: "integer", minimum: 0 },
        requirementFingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
      },
      additionalProperties: false,
    },
    PutCapsuleInterfaceLinkRequest: {
      type: "object",
      required: ["interfaceId", "expectedGeneration"],
      properties: {
        interfaceId: { type: "string", minLength: 1 },
        expectedGeneration: { type: "integer", minimum: 0 },
        expectedRequirementFingerprint: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
      },
      additionalProperties: false,
    },
    RevokeCapsuleInterfaceLinkRequest: {
      type: "object",
      required: ["expectedGeneration"],
      properties: {
        expectedGeneration: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    LegacyOutputInterfaceMigrationCandidate: {
      type: "object",
      required: [
        "capsuleId",
        "capsuleUpdatedAt",
        "installConfigId",
        "installConfigUpdatedAt",
        "outputId",
        "outputDigest",
        "outputNamesDigest",
        "legacyConventionNames",
        "availableOutputNames",
        "mode",
      ],
      properties: {
        capsuleId: { type: "string", minLength: 1 },
        capsuleUpdatedAt: { type: "string", format: "date-time" },
        installConfigId: { type: "string", minLength: 1 },
        installConfigUpdatedAt: { type: "string", format: "date-time" },
        outputId: { type: "string", minLength: 1 },
        outputDigest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        outputNamesDigest: {
          type: "string",
          pattern: "^sha256:[0-9a-f]{64}$",
        },
        legacyConventionNames: {
          type: "array",
          uniqueItems: true,
          items: {
            enum: ["service_exports", "service_bindings", "app_deployment"],
          },
        },
        availableOutputNames: {
          type: "array",
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
        },
        mode: {
          enum: ["service_blueprints", "owner_selection_required"],
        },
        interfaceBlueprintsDigest: {
          type: "string",
          pattern: "^sha256:[0-9a-f]{64}$",
        },
      },
      additionalProperties: false,
    },
    LegacyOutputInterfaceMigrationCompletion: {
      type: "object",
      required: ["capsuleId", "evidenceEventId", "interfaceIds"],
      properties: {
        capsuleId: { type: "string", minLength: 1 },
        evidenceEventId: { type: "string", minLength: 1 },
        interfaceIds: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
        },
      },
      additionalProperties: false,
    },
    LegacyOutputInterfaceMigrationIssue: {
      type: "object",
      required: ["capsuleId", "reason", "detail"],
      properties: {
        capsuleId: { type: "string", minLength: 1 },
        reason: {
          enum: [
            "install_config_missing",
            "current_output_missing",
            "current_output_inconsistent",
            "blueprint_retired",
            "blueprint_output_missing",
          ],
        },
        detail: { type: "string", minLength: 1 },
        names: {
          type: "array",
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
        },
      },
      additionalProperties: false,
    },
    LegacyOutputInterfaceMigrationReportResponse: {
      type: "object",
      required: ["workspaceId", "candidates", "completed", "issues"],
      properties: {
        workspaceId: { type: "string", minLength: 1 },
        candidates: {
          type: "array",
          items: ref("LegacyOutputInterfaceMigrationCandidate"),
        },
        completed: {
          type: "array",
          items: ref("LegacyOutputInterfaceMigrationCompletion"),
        },
        issues: {
          type: "array",
          items: ref("LegacyOutputInterfaceMigrationIssue"),
        },
      },
      additionalProperties: false,
    },
    LegacyOutputInterfaceManualSelection: {
      type: "object",
      required: [
        "name",
        "type",
        "version",
        "document",
        "inputName",
        "outputName",
        "access",
      ],
      properties: {
        name: { type: "string", minLength: 1 },
        type: { type: "string", minLength: 1 },
        version: { type: "string", minLength: 1 },
        document: {},
        inputName: { type: "string", minLength: 1 },
        outputName: { type: "string", minLength: 1 },
        pointer: { type: "string", pattern: "^(|/)" },
        access: ref("InterfaceAccess"),
      },
      additionalProperties: false,
    },
    ConfirmLegacyOutputInterfaceMigrationRequest: {
      type: "object",
      required: ["candidate"],
      properties: {
        candidate: ref("LegacyOutputInterfaceMigrationCandidate"),
        selection: ref("LegacyOutputInterfaceManualSelection"),
      },
      additionalProperties: false,
    },
    ConfirmLegacyOutputInterfaceMigrationResponse: {
      type: "object",
      required: ["capsuleId", "outputId", "interfaceIds", "evidenceEventId"],
      properties: {
        capsuleId: { type: "string", minLength: 1 },
        outputId: { type: "string", minLength: 1 },
        interfaceIds: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", minLength: 1 },
        },
        evidenceEventId: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
  };
}

/** Process inventory, health, capabilities, and the shared Condition shape. */
function processSchemas(): Record<string, Record<string, unknown>> {
  const condition = {
    type: "object",
    required: ["type", "status"],
    properties: {
      type: { type: "string" },
      status: { enum: ["true", "false", "unknown"] },
      reason: { $ref: "#/components/schemas/ConditionReason" },
      message: { type: "string" },
      observedGeneration: { type: "number" },
      lastTransitionAt: { type: "string", format: "date-time" },
    },
    additionalProperties: false,
  };
  return {
    LocalizedText: {
      type: "object",
      required: ["ja", "en"],
      properties: {
        ja: { type: "string" },
        en: { type: "string" },
      },
      additionalProperties: false,
    },
    ConditionReason: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z][A-Za-z0-9._:-]*$",
      description:
        "Open machine-readable condition reason token. Core emits its documented reasons, while installed adapters may add versioned extension reasons without changing the Takosumi API schema.",
    },
    Condition: condition,
    ApiEndpointDescription: {
      type: "object",
      required: ["method", "path", "summary", "auth"],
      properties: {
        method: { enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] },
        path: { type: "string" },
        summary: { type: "string" },
        auth: {
          enum: [
            "none",
            "inventory-bearer",
            "deploy-control-token",
            "metrics-scrape",
          ],
        },
      },
      additionalProperties: false,
    },
    ProcessRoleDescription: {
      type: "object",
      required: ["role", "description"],
      properties: {
        role: {
          enum: ["takosumi-api"],
        },
        description: { type: "string" },
      },
      additionalProperties: false,
    },
    CapabilitiesResponse: {
      type: "object",
      required: ["service", "role", "roleDescription", "endpoints"],
      properties: {
        service: { const: "takosumi" },
        role: {
          enum: ["takosumi-api"],
        },
        roleDescription: ref("ProcessRoleDescription"),
        endpoints: {
          type: "array",
          items: ref("ApiEndpointDescription"),
        },
      },
      additionalProperties: false,
    },
    TakosumiWellKnownFeatures: {
      type: "object",
      required: [
        "stacks",
        "opentofu_runner",
        "oidc",
        "workload_identity",
        "interfaces",
      ],
      properties: {
        stacks: { type: "boolean" },
        opentofu_runner: { type: "boolean" },
        oidc: { type: "boolean" },
        workload_identity: { type: "boolean" },
        interfaces: { type: "boolean" },
      },
      additionalProperties: false,
    },
    TakosumiWellKnownEndpoints: {
      type: "object",
      required: ["api", "capabilities", "openapi", "oidc_issuer"],
      properties: {
        api: { type: "string", format: "uri" },
        capabilities: { type: "string", format: "uri" },
        openapi: { type: "string", format: "uri" },
        oidc_issuer: { type: "string", format: "uri" },
        extensions: {
          type: "object",
          additionalProperties: { type: "string", format: "uri" },
        },
      },
      additionalProperties: false,
    },
    TakosumiWellKnownResponse: {
      type: "object",
      required: ["api_versions", "features", "endpoints"],
      properties: {
        api_versions: {
          type: "array",
          items: { const: "takosumi.dev/v1alpha1" },
        },
        features: ref("TakosumiWellKnownFeatures"),
        endpoints: ref("TakosumiWellKnownEndpoints"),
      },
      additionalProperties: false,
    },
    TakosumiResourceCapabilities: {
      type: "object",
      required: ["Stack"],
      properties: {
        Stack: { type: "boolean" },
      },
      additionalProperties: { type: "boolean" },
    },
    TakosumiAdapterCapabilities: {
      type: "object",
      required: ["opentofu"],
      properties: {
        opentofu: { type: "boolean" },
      },
      additionalProperties: { type: "boolean" },
    },
    TakosumiIdentityCapabilities: {
      type: "object",
      required: ["oidc_issuer", "external_oidc_login", "workload_identity"],
      properties: {
        oidc_issuer: { type: "boolean" },
        external_oidc_login: { type: "boolean" },
        workload_identity: { type: "boolean" },
      },
      additionalProperties: false,
    },
    TakosumiOperatorCapabilities: {
      type: "object",
      required: [
        "multi_tenant_workspaces",
        "workspace_members",
        "runner_pools",
        "operator_connections",
        "target_catalog",
        "db_backed_configuration",
        "cli_api_operations",
        "usage_showback",
        "audit_evidence",
      ],
      properties: {
        multi_tenant_workspaces: { type: "boolean" },
        workspace_members: { type: "boolean" },
        runner_pools: { type: "boolean" },
        operator_connections: { type: "boolean" },
        target_catalog: { type: "boolean" },
        db_backed_configuration: { type: "boolean" },
        cli_api_operations: { type: "boolean" },
        usage_showback: { type: "boolean" },
        audit_evidence: { type: "boolean" },
      },
      additionalProperties: { type: "boolean" },
    },
    TakosumiProductCapabilitiesResponse: {
      type: "object",
      required: [
        "apiVersion",
        "resources",
        "adapters",
        "identity",
        "operator",
        "extensions",
      ],
      properties: {
        apiVersion: { const: "takosumi.dev/v1alpha1" },
        resources: ref("TakosumiResourceCapabilities"),
        adapters: ref("TakosumiAdapterCapabilities"),
        identity: ref("TakosumiIdentityCapabilities"),
        operator: ref("TakosumiOperatorCapabilities"),
        extensions: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
    HealthProbeResponse: {
      type: "object",
      required: ["ok"],
      properties: {
        ok: { type: "boolean" },
        state: { enum: ["ready", "not-ready", "booting"] },
        status: { type: "integer" },
        reason: { type: "string" },
      },
      additionalProperties: {
        oneOf: [
          { type: "string" },
          { type: "number" },
          { type: "integer" },
          { type: "boolean" },
          { type: "array" },
          { type: "object" },
          { type: "null" },
        ],
      },
    },
  };
}

/**
 * OpenTofu module source variants plus the runner contract shapes (state
 * backend, credential references, execution targets, policy, plan artifacts).
 */
function runnerSchemas(): Record<string, Record<string, unknown>> {
  return {
    OpenTofuGitModuleSource: {
      type: "object",
      required: ["kind", "url"],
      properties: {
        kind: { const: "git" },
        url: { type: "string" },
        ref: { type: "string" },
        commit: { type: "string" },
        modulePath: {
          type: "string",
          description:
            "OpenTofu module directory relative to the immutable Source archive; this is not the Git Source subtree.",
        },
      },
      additionalProperties: false,
    },
    OpenTofuModuleSource: {
      allOf: [ref("OpenTofuGitModuleSource")],
      description:
        "Git-backed OpenTofu module source. Source authoring is Git-only; immutable archives are runner transport, not another source kind.",
    },
    RunnerStateLockPolicy: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { type: "string" },
        ref: { type: "string" },
      },
      additionalProperties: false,
    },
    RunnerStateBackend: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { type: "string" },
        ref: { type: "string" },
        lock: ref("RunnerStateLockPolicy"),
      },
      additionalProperties: false,
    },
    RunnerResourceLimits: {
      type: "object",
      properties: {
        maxRunSeconds: { type: "number" },
        maxSourceArchiveBytes: { type: "number" },
        maxSourceDecompressedBytes: { type: "number" },
        cpu: { type: "string" },
        memoryMb: { type: "number" },
      },
      additionalProperties: false,
    },
    RunnerNetworkPolicy: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: { type: "string" },
        allowedHosts: { type: "array", items: { type: "string" } },
        allowedHostPatterns: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
    RunnerSecretExposurePolicy: {
      type: "object",
      required: ["providerCredentials", "tenantWorkerOperatorSecrets"],
      properties: {
        providerCredentials: { type: "string" },
        tenantWorkerOperatorSecrets: { type: "string" },
        redactLogs: { type: "boolean" },
        blockSensitiveOutputs: { type: "boolean" },
      },
      additionalProperties: false,
    },
    PolicyDecision: {
      type: "object",
      required: ["status", "reasons", "checkedAt"],
      properties: {
        status: { enum: ["passed", "blocked"] },
        reasons: { type: "array", items: { type: "string" } },
        checkedAt: { type: "number" },
      },
      additionalProperties: false,
    },
    RunAuditEvent: {
      type: "object",
      required: ["id", "type", "at"],
      properties: {
        id: { type: "string" },
        type: { type: "string" },
        at: { type: "number" },
        actor: { type: "string" },
        message: { type: "string" },
        data: jsonObject,
      },
      additionalProperties: false,
    },
    RunDiagnostic: {
      type: "object",
      required: ["severity", "message"],
      properties: {
        severity: { enum: ["info", "warning", "error"] },
        code: {
          type: "string",
          description:
            "Stable machine-readable classification. Clients must not parse message or detail.",
        },
        message: { type: "string" },
        detail: { type: "string" },
      },
      additionalProperties: false,
    },
    OpenTofuPlanArtifact: {
      type: "object",
      required: ["kind", "ref", "digest"],
      properties: {
        kind: { type: "string" },
        ref: { type: "string" },
        digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        contentType: { type: "string" },
        sizeBytes: {
          type: "number",
          description:
            "Plaintext byte length of the saved Plan, the same bytes `digest` names. The encrypted object at rest is larger by its envelope. PlanRuns recorded before this was corrected carry the sealed object length instead; restore accepts that value only when it equals the exact length of the authenticated object whose plaintext matches `digest`.",
        },
        createdAt: { type: "number" },
      },
      additionalProperties: false,
    },
    RunnerStateLockEvidence: {
      type: "object",
      required: ["status", "backendRef"],
      properties: {
        status: { enum: ["pending", "recorded", "not_required"] },
        backendRef: { type: "string" },
        lockRef: { type: "string" },
        acquiredAt: { type: "number" },
        releasedAt: { type: "number" },
      },
      additionalProperties: false,
    },
  };
}

/** Capsule records and their service-side InstallConfig. */
export function capsuleAndInstallConfigSchemas(): Record<
  string,
  Record<string, unknown>
> {
  return {
    SourceBuildConfig: {
      type: "object",
      required: ["commands", "outputs"],
      description:
        "Credential-free argv build executed against the pinned Git SourceSnapshot before provider credentials are prepared.",
      properties: {
        commands: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            required: ["argv"],
            properties: {
              argv: {
                type: "array",
                minItems: 1,
                maxItems: 32,
                items: {
                  type: "string",
                  minLength: 1,
                  maxLength: 4096,
                  pattern: "^[^\\u0000]*$",
                },
              },
              workingDirectory: {
                type: "string",
                minLength: 1,
                maxLength: 1024,
                pattern:
                  "^(?!.*[\\u0000-\\u001F\\u007F\\u2028\\u2029])(?!\\s)(?!.*\\s$)(?:\\.|(?!/|\\./|\\.\\.?$|\\.\\.?/|[A-Za-z]:)(?!.*\\\\)(?!.*//)(?!.*/\\.\\.?(?:/|$))(?!.*/$).+)$",
              },
            },
            additionalProperties: false,
          },
        },
        outputs: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: {
            type: "string",
            minLength: 1,
            maxLength: 1024,
            pattern:
              "^(?!.*[\\u0000-\\u001F\\u007F\\u2028\\u2029])(?!\\s)(?!.*\\s$)(?!(?:\\.|\\./?)$)(?!/|\\./|\\.\\.?$|\\.\\.?/|[A-Za-z]:)(?!.*\\\\)(?!.*//)(?!.*/\\.\\.?(?:/|$))(?!.*/$).+$",
          },
        },
      },
      additionalProperties: false,
    },
    Capsule: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "projectId",
        "name",
        "slug",
        "sourceId",
        "installConfigId",
        "environment",
        "currentStateGeneration",
        "status",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        projectId: { type: "string" },
        name: { type: "string" },
        slug: { type: "string" },
        sourceId: { type: "string" },
        installConfigId: { type: "string" },
        environment: { type: "string" },
        currentStateVersionId: { type: "string" },
        currentStateGeneration: { type: "number" },
        compatibilityReportId: { type: "string" },
        compatibilityStatus: {
          enum: ["ready", "needs_patch", "unsupported"],
        },
        status: {
          enum: [
            "pending",
            "active",
            "stale",
            "error",
            "disabled",
            "uninstalled",
            "destroyed",
          ],
        },
        autoUpdate: { type: "boolean" },
        uninstall: {
          type: "object",
          description:
            "Latest two-stage uninstall request. While status is `uninstalled` nothing is destroyed before scheduledDestroyAt; the export outcome and teardown progress are recorded here.",
          required: [
            "id",
            "revision",
            "phase",
            "requestedAt",
            "scheduledDestroyAt",
            "previousStatus",
          ],
          properties: {
            id: { type: "string" },
            revision: { type: "integer", minimum: 1 },
            phase: { enum: ["scheduled", "destroying", "cancelled"] },
            requestedAt: { type: "string" },
            scheduledDestroyAt: { type: "string" },
            previousStatus: { enum: ["active", "stale", "error"] },
            cancelledAt: { type: "string" },
            preDestroyExport: {
              type: "object",
              required: ["status", "at"],
              properties: {
                status: { enum: ["exported", "failed", "skipped"] },
                backupId: { type: "string" },
                includesServiceData: { type: "boolean" },
                reason: { type: "string" },
                at: { type: "string" },
              },
              additionalProperties: false,
            },
            destroyPlanRunId: { type: "string" },
            destroyAttempts: { type: "integer", minimum: 1 },
            destroyPlanRequestedAt: { type: "string" },
            finalizeFailures: { type: "integer", minimum: 1 },
            destroyStartedAt: { type: "string" },
            blockedReason: { type: "string" },
            authorizationRejectedAt: { type: "string" },
          },
          additionalProperties: false,
        },
        createdAt: { type: "string" },
        updatedAt: { type: "string" },
      },
      additionalProperties: false,
    },
    InstallConfig: {
      type: "object",
      required: [
        "id",
        "name",
        "variableMapping",
        "outputAllowlist",
        "policy",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        name: { type: "string" },
        sourceSelector: {
          type: "object",
          required: ["url", "path"],
          description:
            "Operator-owned Source coordinate selector. Store/TCS presentation metadata cannot create or override this field.",
          properties: {
            url: { type: "string" },
            path: { type: "string" },
          },
          additionalProperties: false,
        },
        modulePath: { type: "string" },
        sourceBuild: ref("SourceBuildConfig"),
        lifecycleActions: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            required: [
              "apiVersion",
              "kind",
              "id",
              "phase",
              "executor",
              "command",
              "runnerCapability",
            ],
            properties: {
              apiVersion: { const: "takosumi.dev/v1alpha1" },
              kind: { const: "command" },
              id: { type: "string" },
              phase: { enum: ["post_apply", "pre_destroy"] },
              cleanupFor: {
                type: "string",
                minLength: 1,
                maxLength: 128,
                description:
                  "Exact post_apply action id paired with this pre_destroy cleanup action.",
              },
              executor: { enum: ["runner", "operator"] },
              command: {
                type: "array",
                minItems: 1,
                maxItems: 40,
                items: { type: "string" },
              },
              workingDirectory: { type: "string" },
              env: {
                type: "object",
                additionalProperties: { type: "string" },
              },
              timeoutSeconds: {
                type: "integer",
                minimum: 1,
                maximum: 21600,
              },
              runnerCapability: { type: "string" },
              useProviderCredentials: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        variableMapping: { type: "object", additionalProperties: true },
        installContextVariableMapping: {
          type: "object",
          propertyNames: {
            pattern: "^[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*)*$",
          },
          additionalProperties: { enum: ["workspace_id", "capsule_id"] },
        },
        variablePresentation: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "label"],
            properties: {
              name: { type: "string" },
              type: { enum: ["string", "number", "boolean", "json"] },
              format: {
                type: "string",
                minLength: 1,
                maxLength: 64,
                pattern: "^[A-Za-z][A-Za-z0-9._:-]*$",
                description:
                  "Open presentation hint. Unknown hints fall back to a generic input and never grant execution authority.",
              },
              required: { type: "boolean" },
              advanced: { type: "boolean" },
              secret: { type: "boolean" },
              defaultValue: {
                oneOf: [
                  {
                    type: "object",
                    required: ["source", "value"],
                    properties: {
                      source: { const: "literal" },
                      value: {},
                    },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["source"],
                    properties: { source: { const: "capsule_name" } },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["source"],
                    properties: {
                      source: {
                        const: "workspace_scoped_capsule_name",
                      },
                    },
                    additionalProperties: false,
                  },
                ],
              },
              label: { $ref: "#/components/schemas/LocalizedText" },
              helper: { $ref: "#/components/schemas/LocalizedText" },
              placeholder: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        installExperience: {
          type: "object",
          properties: {
            projections: {
              type: "array",
              maxItems: 20,
              items: {
                type: "object",
                required: ["kind"],
                allOf: [
                  {
                    if: {
                      properties: { kind: { const: "oidc_client" } },
                      required: ["kind"],
                    },
                    then: { required: ["variables", "callbackPath"] },
                  },
                ],
                properties: {
                  kind: {
                    enum: [
                      "service_name",
                      "public_endpoint",
                      "initial_secret",
                      "oidc_client",
                      "artifact",
                    ],
                  },
                  variable: { type: "string" },
                  variables: { type: "object", additionalProperties: true },
                  baseDomain: { type: "string" },
                  secretKind: {
                    enum: ["password", "password_or_hash", "token"],
                  },
                  optional: { type: "boolean" },
                  callbackPath: {
                    type: "string",
                    minLength: 1,
                    pattern: "^/",
                  },
                  scopes: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
            features: {
              type: "array",
              maxItems: 32,
              items: {
                type: "object",
                required: ["id", "label", "optional", "inputs"],
                properties: {
                  id: { type: "string" },
                  label: ref("LocalizedText"),
                  optional: { type: "boolean" },
                  inputs: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
              },
            },
            repositoryInstallUx: {
              type: "object",
              required: ["status"],
              properties: {
                status: { const: "accepted" },
                apiVersion: { const: "takosumi.com/v2.6" },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
        interfaceBlueprints: {
          type: "array",
          maxItems: 64,
          items: ref("CapsuleInterfaceBlueprint"),
        },
        outputAllowlist: {
          type: "object",
          additionalProperties: {
            type: "object",
            required: ["from", "type"],
            properties: {
              from: { type: "string" },
              type: {
                enum: [
                  "string",
                  "url",
                  "hostname",
                  "number",
                  "boolean",
                  "json",
                ],
              },
              sensitive: { type: "boolean" },
              required: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        policy: ref("PolicyConfig"),
        store: {
          type: "object",
          required: [
            "order",
            "surface",
            "kind",
            "provider",
            "suggestedName",
            "badge",
            "name",
            "description",
          ],
          properties: {
            source: {
              type: "object",
              required: ["url", "path"],
              properties: {
                url: { type: "string" },
                ref: { type: "string" },
                path: { type: "string" },
              },
              additionalProperties: false,
            },
            order: { type: "integer", minimum: 0 },
            surface: {
              type: "string",
              description:
                "Operator-defined discovery surface with no execution semantics.",
            },
            kind: {
              type: "string",
              description:
                "Operator-defined discovery kind with no execution semantics.",
            },
            provider: { type: "string" },
            suggestedName: { type: "string" },
            badge: { $ref: "#/components/schemas/LocalizedText" },
            name: { $ref: "#/components/schemas/LocalizedText" },
            description: { $ref: "#/components/schemas/LocalizedText" },
            iconUrl: { type: "string" },
          },
          additionalProperties: false,
        },
        backup: {
          type: "object",
          required: ["enabled", "mode"],
          properties: {
            enabled: { type: "boolean" },
            mode: {
              enum: [
                "none",
                "artifact_export",
                "provider_snapshot",
                "custom_command",
              ],
            },
            adapterId: {
              type: "string",
              pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$",
              description:
                "Exact operator-installed producer adapter; required for provider_snapshot.",
            },
            command: { type: "array", items: { type: "string" } },
            outputPath: { type: "string" },
          },
          additionalProperties: false,
        },
        createdAt: { type: "string" },
        updatedAt: { type: "string" },
      },
      additionalProperties: false,
    },
  };
}

/**
 * Capsule Gate / Compatibility Report shapes: findings, provider / resource /
 * data-source / provisioner requirements, and the aggregate report.
 */
export function capsuleSchemas(): Record<string, Record<string, unknown>> {
  return {
    CapsuleCompatibilityFinding: {
      type: "object",
      required: ["severity", "compatibilityImpact", "code", "message"],
      properties: {
        severity: { enum: ["info", "warning", "error"] },
        compatibilityImpact: {
          enum: ["none", "needs_patch", "unsupported"],
          description:
            "Structured effect on the aggregate compatibility level; clients must not infer it from the finding code.",
        },
        code: { type: "string" },
        message: { type: "string" },
        path: { type: "string" },
        suggestion: { type: "string" },
      },
      additionalProperties: false,
    },
    CapsuleProviderPackage: {
      type: "object",
      required: ["source", "allowed"],
      properties: {
        source: {
          type: "string",
          pattern:
            "^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/[a-z0-9_-]+/[a-z0-9_-]+$",
        },
        version: {
          type: "string",
          pattern:
            "^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$",
        },
        allowed: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CapsuleRootProviderRequirement: {
      type: "object",
      required: ["source", "moduleLocalName"],
      properties: {
        source: {
          type: "string",
          pattern:
            "^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/[a-z0-9_-]+/[a-z0-9_-]+$",
        },
        moduleLocalName: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_-]*$",
        },
        childAlias: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_-]*$",
        },
        version: {
          type: "string",
          pattern:
            "^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$",
        },
        credentialRequired: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CapsuleResourceRequirement: {
      type: "object",
      required: ["type", "allowed"],
      properties: {
        type: { type: "string" },
        count: { type: "number" },
        allowed: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CapsuleDataSourceRequirement: {
      type: "object",
      required: ["type", "allowed"],
      properties: {
        type: { type: "string" },
        allowed: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CapsuleProvisionerRequirement: {
      type: "object",
      required: ["type", "allowed"],
      properties: {
        type: { type: "string" },
        allowed: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CapsuleCompatibilityReport: {
      type: "object",
      required: [
        "id",
        "sourceId",
        "sourceSnapshotId",
        "level",
        "findings",
        "providerPackages",
        "rootProviderRequirements",
        "resources",
        "dataSources",
        "provisioners",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        sourceId: { type: "string" },
        capsuleId: { type: "string" },
        sourceSnapshotId: { type: "string" },
        level: {
          enum: ["ready", "needs_patch", "unsupported"],
        },
        findings: {
          type: "array",
          items: ref("CapsuleCompatibilityFinding"),
        },
        providerPackages: {
          type: "array",
          items: ref("CapsuleProviderPackage"),
        },
        rootProviderRequirements: {
          type: "array",
          items: ref("CapsuleRootProviderRequirement"),
        },
        resources: {
          type: "array",
          items: ref("CapsuleResourceRequirement"),
        },
        dataSources: {
          type: "array",
          items: ref("CapsuleDataSourceRequirement"),
        },
        provisioners: {
          type: "array",
          items: ref("CapsuleProvisionerRequirement"),
        },
        rootModuleVariables: {
          type: "array",
          items: { type: "string" },
        },
        rootModuleVariableDeclarations: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "type", "hasDefault"],
            properties: {
              name: { type: "string" },
              type: {
                enum: ["string", "number", "boolean", "json", "unknown"],
              },
              hasDefault: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        rootModuleOutputs: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "sensitive", "ephemeral"],
            properties: {
              name: { type: "string" },
              sensitive: { type: ["boolean", "null"] },
              ephemeral: { type: ["boolean", "null"] },
            },
            additionalProperties: false,
          },
        },
        providerRequirements: {
          type: "array",
          items: ref("ProviderRequirement"),
        },
        providerResolutions: {
          type: "array",
          items: ref("ProviderResolution"),
        },
        createdAt: { type: "string" },
      },
      additionalProperties: false,
    },
  };
}

function providerResolutionSchemas(): Record<string, Record<string, unknown>> {
  return {
    ProviderConnectionMaterialization: {
      type: "string",
      description:
        "Opaque inert audit/UI label. CredentialRecipe controls execution.",
      examples: ["secret", "oauth"],
    },
    ProviderResolutionStatus: {
      enum: [...PUBLIC_PROVIDER_RESOLUTION_STATUSES],
    },
    ProviderRequirement: {
      type: "object",
      required: [
        "providerSource",
        "providerName",
        "modulePath",
        "discoveredFrom",
        "requiredForPhases",
      ],
      properties: {
        providerSource: { type: "string" },
        providerName: { type: "string" },
        alias: { type: "string" },
        versionConstraint: { type: "string" },
        modulePath: { type: "string" },
        discoveredFrom: {
          enum: ["required_providers", "provider_block", "generated_root"],
        },
        requiredForPhases: {
          type: "array",
          items: {
            enum: ["init", "plan", "apply", "destroy", "drift_check"],
          },
        },
      },
      additionalProperties: false,
    },
    ProviderResolution: {
      type: "object",
      required: ["requirement", "status", "evidence"],
      properties: {
        requirement: ref("ProviderRequirement"),
        status: ref("ProviderResolutionStatus"),
        connectionId: { type: "string" },
        blockedReason: { type: "string" },
        evidence: ref("ProviderResolutionEvidence"),
      },
      additionalProperties: false,
    },
    ProviderResolutionEvidence: {
      oneOf: [
        ref("ProviderConnectionResolutionEvidence"),
        ref("BlockedProviderResolutionEvidence"),
      ],
    },
    ProviderConnectionResolutionEvidence: {
      type: "object",
      required: ["kind", "provider", "connectionId", "requiredEnvNames"],
      properties: {
        kind: { const: "provider_connection" },
        provider: { type: "string" },
        connectionId: { type: "string" },
        requiredEnvNames: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
    BlockedProviderResolutionEvidence: {
      type: "object",
      required: ["kind", "provider", "reason"],
      properties: {
        kind: { const: "blocked" },
        provider: { type: "string" },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
  };
}

/**
 * Guided Credential Recipe discovery + unified Provider Connection reads.
 */
function providerConnectionAndRecipeSchemas(): Record<
  string,
  Record<string, unknown>
> {
  return {
    SourceGitConnectionKind: {
      enum: [...SOURCE_GIT_CONNECTION_KINDS],
      description:
        "Source-phase Git credential transport. Provider Connections select a CredentialRecipe instead.",
    },
    ProviderConnectionRecipeRef: {
      type: "object",
      required: ["id", "authMode"],
      properties: {
        id: { type: "string" },
        authMode: { type: "string" },
        secretPartition: {
          type: "string",
          description:
            "Opaque at-rest partition pinned when the connection is created.",
        },
        envNames: { type: "array", items: { type: "string" } },
        fileEnvNames: { type: "array", items: { type: "string" } },
        requiredEnvGroups: {
          type: "array",
          items: { type: "array", items: { type: "string" } },
        },
        declaredEnv: {
          type: "boolean",
          description:
            "Resolved installed-recipe capability pinned by the service; caller values cannot enable it.",
        },
        preRunAction: {
          type: "string",
          description: "Opaque installed pre-run driver token, when selected.",
        },
        runIssuance: {
          allOf: [ref("CredentialRecipeRunIssuance")],
          readOnly: true,
          description:
            "Server-resolved run-issuance authority pinned from the installed recipe mode. Caller-supplied values are rejected.",
        },
      },
      additionalProperties: false,
    },
    CredentialRecipeRunIssuance: {
      type: "object",
      required: [
        "context",
        "operatorConnection",
        "storedMaterial",
        "audience",
        "scopes",
      ],
      properties: {
        context: { const: "capsule-run.v1" },
        operatorConnection: { const: "workspace-bindable" },
        storedMaterial: { const: "none" },
        audience: {
          type: "string",
          minLength: 1,
          maxLength: 2048,
          description:
            "Exact host-owned audience. A recipe driver cannot redirect issuance.",
        },
        scopes: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 256 },
          description:
            "Exact minimal non-admin scope set owned by the installed recipe mode.",
        },
      },
      additionalProperties: false,
      description:
        "Closed run-issued credential descriptor. Core admits it only with the exact installed pre-run driver and stores no credential material.",
    },
    CredentialRecipeMaterial: {
      type: "object",
      required: ["from"],
      properties: {
        from: {
          enum: ["secret", "value", "generated", "literal", "user_defined"],
        },
        name: { type: "string" },
        value: { type: "string" },
      },
      additionalProperties: false,
    },
    CredentialRecipeFileMaterial: {
      allOf: [
        ref("CredentialRecipeMaterial"),
        {
          type: "object",
          properties: {
            envName: { type: "string" },
            mode: { type: "integer" },
          },
        },
      ],
    },
    CredentialRecipePresentationText: {
      oneOf: [
        { type: "string" },
        {
          type: "object",
          additionalProperties: { type: "string" },
        },
      ],
      description:
        "Presentation-only text. Locale keys are open language tags and never affect credential execution.",
    },
    CredentialRecipeInputHint: {
      type: "object",
      properties: {
        label: ref("CredentialRecipePresentationText"),
        placeholder: ref("CredentialRecipePresentationText"),
        required: { type: "boolean" },
        secret: { type: "boolean" },
        hidden: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CredentialRecipeAuthModePresentation: {
      type: "object",
      properties: {
        showInConnectionSetup: { type: "boolean" },
        displayName: ref("CredentialRecipePresentationText"),
        description: ref("CredentialRecipePresentationText"),
        providerConfigFields: {
          type: "object",
          additionalProperties: ref("CredentialRecipePresentationText"),
          description: "Required non-secret fields for scopeHints.providerConfig.",
        },
        setupGuide: {
          type: "object",
          required: ["url"],
          properties: {
            url: { type: "string", format: "uri" },
            steps: {
              type: "array",
              items: ref("CredentialRecipePresentationText"),
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
      description:
        "Optional setup presentation. env/files/preRun remain the only execution authority.",
    },
    CredentialRecipeAuthMode: {
      type: "object",
      properties: {
        env: {
          type: "object",
          additionalProperties: ref("CredentialRecipeMaterial"),
        },
        files: {
          type: "object",
          additionalProperties: ref("CredentialRecipeFileMaterial"),
        },
        preRun: {
          type: "object",
          required: ["type"],
          properties: {
            type: { type: "string" },
            inputs: {
              type: "object",
              additionalProperties: ref("CredentialRecipeMaterial"),
            },
          },
          additionalProperties: false,
        },
        runIssuance: ref("CredentialRecipeRunIssuance"),
        inputHints: {
          type: "object",
          additionalProperties: ref("CredentialRecipeInputHint"),
        },
        presentation: ref("CredentialRecipeAuthModePresentation"),
      },
      additionalProperties: false,
    },
    CredentialRecipe: {
      type: "object",
      required: ["id", "displayName", "terraformSource", "authModes"],
      properties: {
        id: { type: "string" },
        displayName: { type: "string" },
        secretPartition: { type: "string" },
        terraformSource: {
          oneOf: [{ const: "*" }, { type: "array", items: { type: "string" } }],
        },
        envNames: { type: "array", items: { type: "string" } },
        requiredEnvGroups: {
          type: "array",
          items: { type: "array", items: { type: "string" } },
        },
        declaredEnv: { type: "boolean" },
        authModes: {
          type: "object",
          additionalProperties: ref("CredentialRecipeAuthMode"),
        },
      },
      additionalProperties: false,
    },
    ProviderConnection: {
      type: "object",
      required: [
        "id",
        "provider",
        "providerSource",
        "scope",
        "status",
        "materialization",
        "envNames",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        provider: { type: "string" },
        providerSource: { type: "string" },
        credentialRecipe: ref("ProviderConnectionRecipeRef"),
        kind: ref("SourceGitConnectionKind"),
        scope: { enum: ["operator", "workspace"] },
        displayName: { type: "string" },
        status: {
          enum: ["pending", "verified", "revoked", "expired", "error"],
        },
        materialization: ref("ProviderConnectionMaterialization"),
        scopeHints: ref("ConnectionScope"),
        credentialVerification: {
          type: "object",
          required: ["kind", "verifierId"],
          properties: {
            kind: { const: "takosumi.credential-verification@v1" },
            capabilities: {
              type: "array",
              minItems: 1,
              maxItems: 64,
              uniqueItems: true,
              description:
                "Sorted host-attested verification capabilities. verifierId is provenance only and must not be used as eligibility identity.",
              items: {
                type: "string",
                minLength: 1,
                maxLength: 128,
                pattern: "^[a-z0-9][a-z0-9._-]{0,127}$",
              },
            },
            verifierId: {
              type: "string",
              minLength: 1,
              maxLength: 128,
              pattern: "^[a-z0-9][a-z0-9._/@-]{0,127}$",
            },
          },
          additionalProperties: false,
        },
        envNames: { type: "array", items: { type: "string" } },
        fileEnvNames: { type: "array", items: { type: "string" } },
        expiresAt: { type: "string", format: "date-time" },
        verifiedAt: { type: "string", format: "date-time" },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    CredentialRecipeResponse: {
      type: "object",
      required: ["recipe"],
      properties: { recipe: ref("CredentialRecipe") },
      additionalProperties: false,
    },
    ListCredentialRecipesResponse: {
      type: "object",
      required: ["recipes"],
      properties: {
        recipes: { type: "array", items: ref("CredentialRecipe") },
      },
      additionalProperties: false,
    },
    CreateSourceCompatibilityCheckRequest: {
      type: "object",
      properties: {
        sourceSnapshotId: {
          type: "string",
          description:
            "Exact snapshot for a manual check. During repository-assisted compilation, an optional value must equal the latest immutable SourceSnapshot selected by the server.",
        },
        modulePath: {
          type: "string",
          description:
            "Safe relative OpenTofu module directory. With compileInstallUx, an explicit direct-Git or Store hint must exactly match the immutable SourceSnapshot tree-scan index. Omission auto-selects only when the scan found exactly one module.",
        },
        capsuleId: { type: "string" },
        installConfigId: {
          type: "string",
          description:
            "DB-owned InstallConfig selected by a manual caller. Must be omitted when compileInstallUx is true; the server resolves an optional host policy override by repository URL and otherwise uses the generic host policy.",
        },
        compileInstallUx: {
          type: "boolean",
          description:
            "Compile repository-assisted install UX before Capsule creation. Requires capsuleName, rejects capsuleId and installConfigId, and accepts an optional exact tree-scanned modulePath.",
        },
        capsuleName: {
          type: "string",
          description:
            "Prospective Capsule name required for repository install UX compilation.",
        },
      },
      additionalProperties: false,
    },
    CapsuleCompatibilityReportResponse: {
      type: "object",
      required: ["report"],
      properties: {
        report: ref("CapsuleCompatibilityReport"),
        run: ref("Run"),
        repositoryInstallUx: {
          oneOf: [
            {
              type: "object",
              required: ["status"],
              properties: { status: { const: "absent" } },
              additionalProperties: false,
            },
            {
              type: "object",
              required: ["status", "installConfigId"],
              properties: {
                status: { const: "accepted" },
                installConfigId: { type: "string" },
              },
              additionalProperties: false,
            },
            {
              type: "object",
              required: ["status", "diagnosticCode", "message"],
              properties: {
                status: { const: "invalid" },
                diagnosticCode: { type: "string" },
                message: { type: "string" },
              },
              additionalProperties: false,
            },
          ],
        },
      },
      additionalProperties: false,
    },
  };
}

/** Output / StateVersion projections and their read wrappers. */
function outputSchemas(): Record<string, Record<string, unknown>> {
  return {
    Output: {
      type: "object",
      description:
        "Public OpenTofu output projection. Raw output JSON remains an encrypted internal artifact; publicOutputs is the explicit InstallConfig projection and workspaceOutputs is a bounded non-secret capture for the owning Capsule's Interface resolution.",
      required: [
        "id",
        "workspaceId",
        "capsuleId",
        "stateGeneration",
        "publicOutputs",
        "workspaceOutputs",
        "outputDigest",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        capsuleId: { type: "string" },
        stateGeneration: { type: "number" },
        publicOutputs: { type: "object", additionalProperties: true },
        workspaceOutputs: { type: "object", additionalProperties: true },
        outputDigest: { type: "string" },
        createdAt: { type: "string" },
      },
      additionalProperties: false,
    },
    OutputResponse: {
      type: "object",
      required: ["output"],
      properties: {
        output: {
          oneOf: [ref("Output"), { type: "null" }],
        },
      },
      additionalProperties: false,
    },
    StateVersion: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "capsuleId",
        "environment",
        "generation",
        "stateRef",
        "digest",
        "createdByRunId",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        capsuleId: { type: "string" },
        environment: { type: "string" },
        generation: { type: "integer" },
        stateRef: { type: "string" },
        digest: { type: "string" },
        createdByRunId: { type: "string" },
        createdAt: { type: "string" },
      },
      additionalProperties: false,
    },
    ListStateVersionsResponse: {
      type: "object",
      required: ["stateVersions"],
      properties: {
        stateVersions: { type: "array", items: ref("StateVersion") },
        nextCursor: { type: "string" },
      },
      additionalProperties: false,
    },
  };
}

/**
 * Connection records, internal provider resolver records, and the credential
 * creation / OAuth / impersonation / test helper request+response shapes.
 */
function connectionSchemas(): Record<string, Record<string, unknown>> {
  return {
    ConnectionScope: {
      type: "object",
      properties: {
        managedProvider: {
          type: "boolean",
          deprecated: true,
          readOnly: true,
          description:
            "Stored-row decode compatibility only. It grants no credential or binding authority and new writes are rejected.",
        },
        providerConfig: {
          type: "object",
          additionalProperties: true,
        },
        moduleInputDefaults: {
          type: "object",
          additionalProperties: true,
        },
        providerSettings: {
          type: "object",
          description:
            "Opaque non-secret settings decoded only by the explicitly selected provider helper or credential recipe driver.",
          additionalProperties: true,
        },
        managedProviderProfile: {
          type: "string",
          deprecated: true,
          readOnly: true,
          description:
            "Stored-row decode compatibility only. It grants no credential or extension authority and new writes are rejected.",
        },
      },
      additionalProperties: false,
    },
    CreateConnectionFile: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: {
          type: "string",
          description:
            "Relative credential file path to create in the runner sandbox.",
        },
        content: {
          type: "string",
          description:
            "Write-only credential file content. Stored encrypted and never echoed.",
        },
        mode: {
          type: "integer",
          minimum: 0,
          maximum: 511,
          description:
            "POSIX file mode for the generated credential file. Defaults to 0600.",
        },
        envName: {
          type: "string",
          description:
            "Optional env var name whose value becomes the generated credential file path.",
        },
      },
      additionalProperties: false,
    },
    CreateConnectionRequest: {
      type: "object",
      required: ["provider", "values"],
      properties: {
        workspaceId: { type: "string" },
        provider: { type: "string" },
        credentialRecipe: ref("ProviderConnectionRecipeRef"),
        kind: ref("SourceGitConnectionKind"),
        materialization: ref("ProviderConnectionMaterialization"),
        displayName: { type: "string" },
        scope: { enum: ["operator", "workspace"] },
        scopeHints: ref("ConnectionScope"),
        expiresAt: { type: "string", format: "date-time" },
        values: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            "Write-only credential values keyed by env name. Never echoed.",
        },
        files: {
          type: "array",
          items: ref("CreateConnectionFile"),
          description:
            "Write-only credential files for generic-env Provider Connections. File contents are never echoed.",
        },
      },
      additionalProperties: false,
    },
    ConnectionResponse: {
      type: "object",
      required: ["connection"],
      properties: {
        connection: ref("ProviderConnection"),
      },
      additionalProperties: false,
    },
    ListConnectionsResponse: {
      type: "object",
      required: ["connections"],
      properties: {
        connections: { type: "array", items: ref("ProviderConnection") },
      },
      additionalProperties: false,
    },
    ConnectionSetupRequest: {
      type: "object",
      required: ["values"],
      properties: {
        workspaceId: { type: "string" },
        provider: { type: "string" },
        displayName: { type: "string" },
        scope: { enum: ["operator", "workspace"] },
        scopeHints: ref("ConnectionScope"),
        expiresAt: { type: "string", format: "date-time" },
        values: {
          type: "object",
          additionalProperties: { type: "string" },
          description:
            "Write-only credential values passed to the explicitly selected provider-owned setup helper; values are never echoed.",
        },
        files: {
          type: "array",
          items: ref("CreateConnectionFile"),
          description:
            "Write-only credential files passed to the explicitly selected provider-owned setup helper.",
        },
      },
      additionalProperties: false,
    },
    ConnectionOAuthStartRequest: {
      type: "object",
      properties: {
        workspaceId: { type: "string" },
        displayName: { type: "string" },
        scope: { enum: ["operator", "workspace"] },
        scopeHints: ref("ConnectionScope"),
        expiresAt: { type: "string", format: "date-time" },
        redirectUri: { type: "string" },
        successRedirectUri: { type: "string" },
      },
      additionalProperties: false,
    },
    ConnectionOAuthStartResponse: {
      type: "object",
      required: ["authorizationUrl", "state"],
      properties: {
        authorizationUrl: { type: "string" },
        state: { type: "string" },
        expiresAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    TestConnectionResponse: {
      type: "object",
      required: ["status"],
      properties: {
        status: { enum: ["verified", "pending", "expired"] },
        detail: { type: "string" },
      },
      additionalProperties: false,
    },
  };
}

/** Git Source registrations, SourceSnapshots, and source-sync run shapes. */
export function sourceSchemas(): Record<string, Record<string, unknown>> {
  return {
    Source: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "name",
        "url",
        "defaultRef",
        "defaultPath",
        "status",
        "autoSync",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        ownerCapsuleId: {
          type: "string",
          readOnly: true,
          description: "Exclusive app owner, immutable once assigned during Source or initial app creation.",
        },
        name: { type: "string" },
        url: { type: "string" },
        defaultRef: { type: "string" },
        defaultPath: {
          type: "string",
          description:
            "Canonical Git repository subtree captured, archived, and scanned. Defaults to `.` and never selects an OpenTofu module.",
        },
        authConnectionId: { type: "string" },
        status: { enum: ["active", "disabled", "error"] },
        autoSync: { type: "boolean" },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    SourceSnapshot: {
      type: "object",
      required: [
        "id",
        "origin",
        "workspaceId",
        "sourceId",
        "url",
        "ref",
        "resolvedCommit",
        "path",
        "archiveRef",
        "archiveDigest",
        "archiveSizeBytes",
        "fetchedByRunId",
        "fetchedAt",
      ],
      properties: {
        id: { type: "string" },
        origin: { const: "git" },
        workspaceId: { type: "string" },
        sourceId: { type: "string" },
        url: { type: "string" },
        ref: { type: "string" },
        resolvedCommit: { type: "string" },
        resolvedRef: { type: "string" },
        path: {
          type: "string",
          description:
            "Canonical Git repository subtree captured in this immutable Snapshot; module paths are relative to the resulting archive.",
        },
        archiveRef: { type: "string" },
        archiveDigest: { type: "string" },
        archiveSizeBytes: { type: "number" },
        repositoryManifest: {
          oneOf: [
            {
              type: "object",
              required: ["status"],
              properties: { status: { const: "absent" } },
              additionalProperties: false,
            },
            {
              type: "object",
              required: ["status", "digest"],
              properties: {
                status: { const: "present" },
                digest: {
                  type: "string",
                  pattern: "^sha256:[0-9a-f]{64}$",
                },
              },
              additionalProperties: false,
            },
            {
              type: "object",
              required: ["status", "reason"],
              properties: {
                status: { const: "invalid" },
                reason: {
                  enum: [
                    "not_regular_file",
                    "too_large",
                    "invalid_utf8",
                    "invalid_document",
                  ],
                },
                digest: {
                  type: "string",
                  pattern: "^sha256:[0-9a-f]{64}$",
                },
              },
              additionalProperties: false,
            },
          ],
        },
        fetchedByRunId: { type: "string" },
        fetchedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    SourceSyncRun: {
      type: "object",
      required: [
        "id",
        "kind",
        "workspaceId",
        "sourceId",
        "url",
        "ref",
        "path",
        "archiveRef",
        "status",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        kind: { enum: ["source_sync"] },
        workspaceId: { type: "string" },
        sourceId: { type: "string" },
        url: { type: "string" },
        ref: { type: "string" },
        path: { type: "string" },
        archiveRef: { type: "string" },
        intent: { enum: ["observe", "manual_plan"] },
        status: { enum: ["queued", "running", "succeeded", "failed"] },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
        startedAt: { type: "string", format: "date-time" },
        finishedAt: { type: "string", format: "date-time" },
        resolvedCommit: { type: "string" },
        archiveDigest: { type: "string" },
        archiveSizeBytes: { type: "number" },
        snapshotId: { type: "string" },
        requestedSnapshotId: {
          type: "string",
          description: "Original snapshot allocation when an unchanged sync reuses its canonical snapshotId.",
        },
        phaseTimings: {
          type: "array",
          items: {
            type: "object",
            required: ["phase", "startedAt", "finishedAt", "durationMs"],
            properties: {
              phase: { type: "string" },
              startedAt: { type: "string", format: "date-time" },
              finishedAt: { type: "string", format: "date-time" },
              durationMs: { type: "number" },
            },
            additionalProperties: false,
          },
        },
        error: { type: "string" },
      },
      additionalProperties: false,
    },
    CreateSourceRequest: {
      type: "object",
      required: ["workspaceId", "name", "url"],
      properties: {
        workspaceId: { type: "string" },
        name: { type: "string" },
        url: { type: "string" },
        defaultRef: { type: "string" },
        defaultPath: {
          type: "string",
          description:
            "Canonical Git repository subtree to capture, archive, and scan. Defaults to `.` and is distinct from modulePath.",
        },
        authConnectionId: { type: "string" },
        autoSync: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CreateSourceResponse: {
      type: "object",
      required: ["source", "hookSecret"],
      properties: {
        source: ref("Source"),
        hookSecret: {
          type: "string",
          description:
            "Per-source webhook bearer. Returned exactly once at creation; stored hashed.",
        },
      },
      additionalProperties: false,
    },
    RotateSourceHookSecretResponse: {
      type: "object",
      required: ["source", "hookSecret"],
      properties: {
        source: ref("Source"),
        hookSecret: {
          type: "string",
          pattern: "^whk_[0-9a-f]{64}$",
          description: "Server-generated 256-bit webhook bearer, returned once with no-store after rotation. Only its hash is stored; the previous bearer is immediately invalidated. Never automatically retry this fresh POST.",
        },
      },
      additionalProperties: false,
    },
    SourceResponse: {
      type: "object",
      required: ["source"],
      properties: { source: ref("Source") },
      additionalProperties: false,
    },
    ListSourcesResponse: {
      type: "object",
      required: ["sources"],
      properties: { sources: { type: "array", items: ref("Source") } },
      additionalProperties: false,
    },
    PatchSourceRequest: {
      type: "object",
      properties: {
        name: { type: "string" },
        defaultRef: { type: "string" },
        defaultPath: { type: "string" },
        authConnectionId: { type: ["string", "null"] },
        status: { enum: ["active", "disabled", "error"] },
        autoSync: { type: "boolean" },
      },
      additionalProperties: false,
    },
    CreateSourceSyncRequest: {
      type: "object",
      properties: {
        intent: { enum: ["observe", "manual_plan"] },
        expectedRef: {
          type: "string",
          pattern: "^[0-9a-fA-F]{40}$",
          description:
            "Optional exact immutable commit expected before dispatching this sync.",
        },
      },
      additionalProperties: false,
    },
    CreateSourceSyncResponse: {
      type: "object",
      required: ["run"],
      properties: { run: ref("SourceSyncRun") },
      additionalProperties: false,
    },
    ListSourceSnapshotsResponse: {
      type: "object",
      required: ["snapshots"],
      properties: {
        snapshots: { type: "array", items: ref("SourceSnapshot") },
      },
      additionalProperties: false,
    },
    StableSourceTagResolutionRequest: {
      type: "object",
      required: ["url"],
      properties: { url: { type: "string", format: "uri" } },
      additionalProperties: false,
    },
    StableSourceTagResolutionResponse: {
      type: "object",
      required: ["tag", "commit"],
      properties: {
        tag: { type: "string" },
        commit: { type: "string", pattern: "^[0-9a-f]{40}$|^[0-9a-f]{64}$" },
      },
      additionalProperties: false,
    },
    RepositoryModuleProviderPackage: {
      type: "object",
      required: ["source"],
      properties: {
        source: {
          type: "string",
          pattern:
            "^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/[a-z0-9_-]+/[a-z0-9_-]+$",
        },
        version: {
          type: "string",
          pattern:
            "^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$",
        },
      },
      additionalProperties: false,
    },
    RepositoryModuleRootProviderRequirement: {
      type: "object",
      required: ["source", "moduleLocalName"],
      properties: {
        source: {
          type: "string",
          pattern:
            "^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/[a-z0-9_-]+/[a-z0-9_-]+$",
        },
        moduleLocalName: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_-]*$",
        },
        childAlias: {
          type: "string",
          pattern: "^[A-Za-z_][A-Za-z0-9_-]*$",
        },
        version: {
          type: "string",
          pattern:
            "^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$",
        },
      },
      additionalProperties: false,
    },
    SourceSnapshotInstallModule: {
      type: "object",
      required: ["path", "providerPackages", "rootProviderRequirements"],
      properties: {
        path: {
          type: "string",
          minLength: 1,
          description:
            "Canonical module directory relative to the SourceSnapshot archive; individual .tf files are never choices.",
        },
        providerPackages: {
          type: "array",
          maxItems: 256,
          items: ref("RepositoryModuleProviderPackage"),
        },
        rootProviderRequirements: {
          type: "array",
          maxItems: 256,
          items: ref("RepositoryModuleRootProviderRequirement"),
        },
      },
      additionalProperties: false,
    },
    SourceSnapshotInstallModulesResponse: {
      description:
        "Immutable tracked-tree projection. V1 follows only vendored local ./ and ../ module edges; any remote module source, pinned or unpinned, makes discovery invalid rather than granting network fetch authority.",
      oneOf: [
        {
          type: "object",
          required: [
            "status",
            "sourceSnapshotId",
            "scopePath",
            "reason",
            "modules",
          ],
          properties: {
            status: { const: "invalid" },
            sourceSnapshotId: { type: "string" },
            scopePath: {
              type: "string",
              minLength: 1,
              description:
                "Exact Git Source subtree captured by the Snapshot. modules[].path remains relative to this archive and is never joined into this field.",
            },
            reason: {
              enum: [
                "scan_unavailable",
                "scan_failed",
                "file_limit_exceeded",
                "file_too_large",
                "total_bytes_exceeded",
                "module_limit_exceeded",
                "configuration_invalid",
              ],
            },
            modules: { type: "array", maxItems: 0, items: {} },
          },
          additionalProperties: false,
        },
        {
          type: "object",
          required: [
            "status",
            "sourceSnapshotId",
            "scopePath",
            "modules",
          ],
          properties: {
            status: { const: "ready" },
            sourceSnapshotId: { type: "string" },
            scopePath: {
              type: "string",
              minLength: 1,
              description:
                "Exact Git Source subtree captured by the Snapshot. modules[].path remains relative to this archive and is never joined into this field.",
            },
            modules: {
              type: "array",
              minItems: 0,
              maxItems: 32,
              items: ref("SourceSnapshotInstallModule"),
            },
          },
          additionalProperties: false,
        },
      ],
    },
  };
}

/** Shared response stubs used by no-content process and control routes. */
function responseSchemas(): Record<string, Record<string, unknown>> {
  return {
    EmptyResponse: {
      description: "No response body.",
    },
  };
}

/** Provider-neutral OSS disabled/showback settings and usage records. */
function billingSchemas(): Record<string, Record<string, unknown>> {
  return {
    BillingSettings: {
      oneOf: [
        {
          type: "object",
          required: ["mode"],
          properties: {
            mode: { const: "disabled" },
          },
          additionalProperties: false,
        },
        {
          type: "object",
          required: ["mode"],
          properties: {
            mode: { const: "showback" },
          },
          additionalProperties: false,
        },
      ],
    },
    UsageEvent: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "kind",
        "quantity",
        "usdMicros",
        "ratingStatus",
        "source",
        "idempotencyKey",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        capsuleId: { type: "string" },
        runId: { type: "string" },
        meterId: {
          type: "string",
          description: "Stable producer-defined resource meter id.",
        },
        resourceFamily: {
          type: "string",
          description: "Stable producer-defined resource family token.",
        },
        resourceId: { type: "string" },
        operation: { type: "string" },
        resourceMetadata: {
          type: "object",
          description: "Optional non-secret producer-defined metadata.",
          additionalProperties: {
            anyOf: [
              { type: "string" },
              { type: "number" },
              { type: "boolean" },
              { type: "null" },
            ],
          },
        },
        kind: { type: "string" },
        quantity: { type: "number" },
        usdMicros: {
          type: "integer",
          description:
            "USD-denominated usage amount in micros. 1 USD = 1,000,000 micros.",
        },
        ratingStatus: {
          type: "string",
          enum: ["rated", "unrated"],
          description:
            "Whether usdMicros came from an explicit host rating policy. Unrated events always carry zero.",
        },
        source: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[a-z0-9][a-z0-9_.:-]*$",
          description:
            "Open usage producer token. runner is reserved for Core; operator-installed meters use their own stable token.",
        },
        idempotencyKey: { type: "string" },
        createdAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    WorkspaceBillingResponse: {
      type: "object",
      required: ["billing"],
      properties: {
        billing: {
          type: "object",
          required: ["settings"],
          properties: {
            settings: ref("BillingSettings"),
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    WorkspaceUsageResponse: {
      type: "object",
      required: ["usageEvents"],
      properties: {
        usageEvents: { type: "array", items: ref("UsageEvent") },
      },
      additionalProperties: false,
    },
    BillingSettingsUpdateRequest: {
      type: "object",
      required: ["billingSettings"],
      properties: {
        billingSettings: ref("BillingSettings"),
      },
      additionalProperties: false,
    },
  };
}

/** Workspace, Project, Capsule request/response, and InstallConfig wrappers. */
export function workspaceProjectAndCapsuleRequestSchemas(): Record<
  string,
  Record<string, unknown>
> {
  return {
    Workspace: {
      type: "object",
      required: [
        "id",
        "handle",
        "displayName",
        "type",
        "ownerUserId",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        handle: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{1,38}$" },
        displayName: { type: "string" },
        type: { enum: ["personal", "organization"] },
        ownerUserId: { type: "string" },
        billingSettings: ref("BillingSettings"),
        archivedAt: { type: "string", format: "date-time" },
        policy: ref("PolicyConfig"),
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    CreateWorkspaceRequest: {
      type: "object",
      required: ["handle", "displayName", "type", "ownerUserId"],
      properties: {
        handle: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{1,38}$" },
        displayName: { type: "string" },
        type: { enum: ["personal", "organization"] },
        ownerUserId: { type: "string" },
      },
      additionalProperties: false,
    },
    WorkspaceResponse: {
      type: "object",
      required: ["workspace"],
      properties: { workspace: ref("Workspace") },
      additionalProperties: false,
    },
    ListWorkspacesResponse: {
      type: "object",
      required: ["workspaces"],
      properties: {
        workspaces: { type: "array", items: ref("Workspace") },
      },
      additionalProperties: false,
    },
    Project: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "name",
        "slug",
        "projectJson",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        name: { type: "string" },
        slug: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9-]{0,62}$",
        },
        projectJson: { type: "object", additionalProperties: true },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    CreateProjectRequest: {
      type: "object",
      required: ["name", "slug"],
      properties: {
        name: { type: "string", minLength: 1 },
        slug: {
          type: "string",
          pattern: "^[a-z0-9][a-z0-9-]{0,62}$",
        },
        projectJson: { type: "object", additionalProperties: true },
      },
      additionalProperties: false,
    },
    ProjectResponse: {
      type: "object",
      required: ["project"],
      properties: { project: ref("Project") },
      additionalProperties: false,
    },
    ListProjectsResponse: {
      type: "object",
      required: ["projects"],
      properties: {
        projects: { type: "array", items: ref("Project") },
      },
      additionalProperties: false,
    },
    PatchCapsuleRequest: {
      type: "object",
      required: ["status"],
      properties: {
        status: { enum: ["active", "stale", "error"] },
      },
      additionalProperties: false,
    },
    CapsulePlanRequest: {
      type: "object",
      properties: {
        compatibilityReportId: { type: "string" },
        requireInitialState: { const: true },
        runnerId: { type: "string" },
      },
      additionalProperties: false,
    },
    CapsuleDestroyPlanRequest: {
      type: "object",
      properties: {
        recoverySourceSnapshotId: {
          type: "string",
          description:
            "Unrestricted-operator-only latest SourceSnapshot override for a reviewed destroy recovery plan.",
        },
        runnerId: { type: "string" },
      },
      additionalProperties: false,
    },
    CapsuleResponse: {
      type: "object",
      required: ["capsule"],
      properties: {
        capsule: ref("Capsule"),
      },
      additionalProperties: false,
    },
    DeleteCapsuleResponse: {
      oneOf: [
        {
          type: "object",
          required: ["capsule"],
          properties: {
            capsule: ref("Capsule"),
            graceDays: { type: "integer", minimum: 0, maximum: 365 },
            abandoned: { const: true },
            alreadyDeleted: { const: true },
          },
          additionalProperties: false,
        },
        ref("RunResponse"),
      ],
    },
    ListCapsulesResponse: {
      type: "object",
      required: ["capsules"],
      properties: {
        capsules: { type: "array", items: ref("Capsule") },
      },
      additionalProperties: false,
    },
    ListInstallConfigsResponse: {
      type: "object",
      required: ["installConfigs"],
      properties: {
        installConfigs: { type: "array", items: ref("InstallConfig") },
      },
      additionalProperties: false,
    },
    InstallConfigPatchV1: {
      type: "object",
      required: ["kind"],
      minProperties: 2,
      description:
        "Versioned service-side InstallConfig contribution. The target InstallConfig id is selected explicitly in the route; identity, source, Store metadata, runner choice, and timestamps are not patch fields.",
      properties: {
        kind: { const: "takosumi.install-config-patch@v1" },
        variableMapping: { type: "object", additionalProperties: true },
        variablePresentation: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            required: ["name", "label"],
            properties: {
              name: { type: "string" },
              type: { enum: ["string", "number", "boolean", "json"] },
              format: { type: "string" },
              required: { type: "boolean" },
              advanced: { type: "boolean" },
              secret: { type: "boolean" },
              defaultValue: {
                oneOf: [
                  {
                    type: "object",
                    required: ["source", "value"],
                    properties: {
                      source: { const: "literal" },
                      value: {},
                    },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["source"],
                    properties: { source: { const: "capsule_name" } },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["source"],
                    properties: {
                      source: { const: "workspace_scoped_capsule_name" },
                    },
                    additionalProperties: false,
                  },
                ],
              },
              label: ref("LocalizedText"),
              helper: ref("LocalizedText"),
              placeholder: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        installExperience: {
          type: "object",
          properties: {
            projections: {
              type: "array",
              maxItems: 20,
              items: {
                oneOf: [
                  {
                    type: "object",
                    required: ["kind", "variable"],
                    properties: {
                      kind: { const: "service_name" },
                      variable: { type: "string" },
                    },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["kind", "variables"],
                    properties: {
                      kind: { const: "public_endpoint" },
                      variables: {
                        type: "object",
                        properties: {
                          subdomain: { type: "string" },
                          url: { type: "string" },
                          routePattern: { type: "string" },
                        },
                        additionalProperties: false,
                      },
                      baseDomain: { type: "string" },
                    },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["kind", "variable"],
                    properties: {
                      kind: { const: "initial_secret" },
                      variable: { type: "string" },
                      secretKind: {
                        enum: ["password", "password_or_hash", "token"],
                      },
                      optional: { type: "boolean" },
                    },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["kind", "variables", "callbackPath"],
                    properties: {
                      kind: { const: "oidc_client" },
                      variables: {
                        type: "object",
                        properties: {
                          issuerUrl: { type: "string" },
                          accountsUrl: { type: "string" },
                          clientId: { type: "string" },
                          redirectUri: { type: "string" },
                        },
                        additionalProperties: false,
                      },
                      callbackPath: { type: "string" },
                      scopes: { type: "array", items: { type: "string" } },
                    },
                    additionalProperties: false,
                  },
                  {
                    type: "object",
                    required: ["kind", "variables"],
                    properties: {
                      kind: { const: "artifact" },
                      variables: {
                        type: "object",
                        properties: {
                          url: { type: "string" },
                          sha256: { type: "string" },
                        },
                        additionalProperties: false,
                      },
                    },
                    additionalProperties: false,
                  },
                ],
              },
            },
          },
          additionalProperties: false,
        },
        outputAllowlist: {
          type: "object",
          additionalProperties: {
            type: "object",
            required: ["from", "type"],
            properties: {
              from: { type: "string" },
              type: {
                enum: [
                  "string",
                  "url",
                  "hostname",
                  "number",
                  "boolean",
                  "json",
                ],
              },
              required: { type: "boolean" },
              sensitive: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        interfaceBlueprints: {
          type: "array",
          maxItems: 64,
          items: ref("CapsuleInterfaceBlueprint"),
        },
        lifecycleActions: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            required: [
              "apiVersion",
              "kind",
              "id",
              "phase",
              "executor",
              "command",
              "runnerCapability",
            ],
            properties: {
              apiVersion: { const: "takosumi.dev/v1alpha1" },
              kind: { const: "command" },
              id: { type: "string" },
              phase: { enum: ["post_apply", "pre_destroy"] },
              cleanupFor: {
                type: "string",
                minLength: 1,
                maxLength: 128,
                description:
                  "Exact post_apply action id paired with this pre_destroy cleanup action.",
              },
              executor: { enum: ["runner", "operator"] },
              command: { type: "array", items: { type: "string" } },
              workingDirectory: { type: "string" },
              env: {
                type: "object",
                additionalProperties: { type: "string" },
              },
              timeoutSeconds: { type: "integer", minimum: 1, maximum: 21600 },
              runnerCapability: { type: "string" },
              useProviderCredentials: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        lifecycleActionPolicy: {
          oneOf: [
            { type: "null" },
            {
              type: "object",
              required: ["allowedExecutors", "allowedRunnerCapabilities"],
              properties: {
                allowedExecutors: {
                  type: "array",
                  items: { enum: ["runner", "operator"] },
                },
                allowedRunnerCapabilities: {
                  type: "array",
                  items: { type: "string" },
                },
                allowProviderCredentials: { type: "boolean" },
              },
              additionalProperties: false,
            },
          ],
        },
      },
      additionalProperties: false,
    },
    CapsuleConfigurationRestoreRequest: {
      type: "object",
      required: [
        "kind",
        "bundleDigest",
        "migrationId",
        "workspaceId",
        "sourceId",
        "sourceSnapshotId",
        "compatibilityCheckRunId",
        "compatibilityReportId",
        "capsule",
        "configuration",
        "providerBindings",
      ],
      properties: {
        kind: { const: "takosumi.capsule-configuration-restore@v1" },
        bundleDigest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        migrationId: { type: "string" },
        workspaceId: { type: "string" },
        sourceId: { type: "string" },
        sourceSnapshotId: { type: "string" },
        compatibilityCheckRunId: { type: "string" },
        compatibilityReportId: { type: "string" },
        capsule: {
          type: "object",
          required: ["name", "environment"],
          properties: {
            name: { type: "string" },
            environment: { type: "string" },
            autoUpdate: { type: "boolean" },
          },
          additionalProperties: false,
        },
        configuration: {
          type: "object",
          required: ["variableMapping", "outputAllowlist", "policy"],
          properties: {
            modulePath: { type: "string" },
            sourceBuild: ref("SourceBuildConfig"),
            lifecycleActions: { type: "array", items: { type: "object" } },
            runnerId: { type: "string" },
            variableMapping: { type: "object", additionalProperties: true },
            variablePresentation: { type: "array", items: { type: "object" } },
            installExperience: { type: "object" },
            outputAllowlist: { type: "object", additionalProperties: true },
            policy: ref("PolicyConfig"),
            store: { type: "object" },
            interfaceBlueprints: {
              type: "array",
              items: ref("CapsuleInterfaceBlueprint"),
            },
            requiredInterfaces: { type: "array", items: { type: "object" } },
            runtimeBindingMaterialization: { type: "object" },
          },
          additionalProperties: false,
        },
        providerBindings: {
          type: "array",
          maxItems: 0,
          description:
            "Must be empty. Provider credentials and bindings are target-owned and never imported from a migration bundle.",
        },
      },
      additionalProperties: false,
    },
    CapsuleConfigurationRestoreResponse: {
      type: "object",
      required: ["restore", "links"],
      properties: {
        restore: {
          type: "object",
          required: [
            "kind",
            "bundleDigest",
            "requestDigest",
            "capsuleId",
            "installConfigId",
            "planRunId",
            "replayed",
          ],
          properties: {
            kind: { const: "takosumi.capsule-configuration-restore@v1" },
            bundleDigest: { type: "string" },
            requestDigest: { type: "string" },
            capsuleId: { type: "string" },
            installConfigId: { type: "string" },
            planRunId: { type: "string" },
            replayed: { type: "boolean" },
          },
          additionalProperties: false,
        },
        links: {
          type: "object",
          required: ["run"],
          properties: { run: { type: "string" } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    InstallConfigResponse: {
      type: "object",
      required: ["installConfig"],
      properties: {
        installConfig: ref("InstallConfig"),
      },
      additionalProperties: false,
    },
    PatchWorkspaceRequest: {
      type: "object",
      properties: {
        displayName: { type: "string" },
        policy: ref("PolicyConfig"),
        archived: { type: "boolean" },
      },
      additionalProperties: false,
      minProperties: 1,
    },
  };
}

/** Run + RunGroup ledger shapes and their log/event/read wrappers. */
function runSchemas(): Record<string, Record<string, unknown>> {
  return {
    Run: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "type",
        "status",
        "createdBy",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        runGroupId: { type: "string" },
        workspaceId: { type: "string" },
        planRunId: {
          type: "string",
          description:
            "Exact PlanRun consumed by this ApplyRun; absent on non-apply or legacy rows.",
        },
        sourceId: { type: "string" },
        subject: {
          type: "object",
          required: ["kind", "id"],
          properties: {
            kind: { enum: ["capsule", "source"] },
            id: { type: "string" },
          },
          additionalProperties: false,
        },
        capsuleId: { type: "string" },
        environment: { type: "string" },
        type: {
          description:
            "Run type. `restore` is a destructive Backup-backed state restore that is created waiting_approval and dispatches only after approval. `state_recovery` records an operator-only state attachment; it does not execute OpenTofu or publish Outputs.",
          enum: [
            "source_sync",
            "compatibility_check",
            "artifact",
            "plan",
            "apply",
            "destroy_plan",
            "destroy_apply",
            "drift_check",
            "backup",
            "restore",
            "state_recovery",
          ],
        },
        status: {
          enum: [
            "queued",
            "running",
            "waiting_approval",
            "succeeded",
            "failed",
            "cancelled",
            "expired",
          ],
        },
        sourceSnapshotId: { type: "string" },
        dependencySnapshotId: {
          type: "string",
          readOnly: true,
          description: "Historical reference only; dependency-pinned plans must be re-planned.",
        },
        compatibilityReportId: { type: "string" },
        baseStateGeneration: { type: "integer" },
        planDigest: { type: "string" },
        planArtifactRef: { type: "string" },
        applyExpected: { $ref: "#/components/schemas/RunApplyExpectedGuard" },
        summary: { $ref: "#/components/schemas/RunChangeSummary" },
        planResources: {
          type: "array",
          items: ref("RunPlanResource"),
        },
        policyStatus: { enum: ["pass", "warn", "deny"] },
        policyReasons: {
          type: "array",
          maxItems: RUN_POLICY_REASON_LIMIT,
          items: ref("RunPolicyReason"),
        },
        origin: ref("RunPlanOrigin"),
        providerResolutions: {
          type: "array",
          items: ref("ProviderResolution"),
        },
        runEnvironmentEvidenceDigest: { type: "string" },
        redactionProfileId: { type: "string" },
        requiresApproval: { type: "boolean" },
        backupId: { type: "string" },
        restoreStateGeneration: { type: "integer" },
        restoreServiceData: { type: "boolean" },
        restoredStateVersionId: { type: "string" },
        restoredFromStateVersionId: { type: "string" },
        restoredServiceData: ref("RunServiceDataRestoreResult"),
        stateRecovery: ref("RunStateRecovery"),
        errorCode: { type: "string" },
        createdBy: { type: "string" },
        createdAt: { type: "string", format: "date-time" },
        startedAt: { type: "string", format: "date-time" },
        finishedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    RunServiceDataRestoreResult: {
      type: "object",
      required: ["status", "ref", "digest", "sizeBytes"],
      properties: {
        status: { enum: ["restored"] },
        ref: { type: "string" },
        digest: { type: "string" },
        sizeBytes: { type: "integer" },
        restoredCount: { type: "integer" },
      },
      additionalProperties: false,
    },
    RunStateRecovery: {
      type: "object",
      description: "Value-free provenance for operator state-only recovery. State bytes and artifact coordinates are not public Run fields.",
      required: ["failedApplyRunId", "recoveredStateVersionId", "sourceSnapshotId", "artifactEvidenceDigest", "plaintextSha256", "encryptedDigest"],
      properties: {
        failedApplyRunId: { type: "string" },
        recoveredStateVersionId: { type: "string" },
        sourceSnapshotId: { type: "string" },
        artifactEvidenceDigest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        plaintextSha256: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        encryptedDigest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
      },
      additionalProperties: false,
    },
    RunApplyExpectedGuard: {
      type: "object",
      required: [
        "planId",
        "runnerId",
        "sourceDigest",
        "variablesDigest",
        "policyDecisionDigest",
        "planDigest",
        "planArtifactDigest",
      ],
      properties: {
        planId: { type: "string" },
        capsuleId: { type: "string" },
        currentStateVersionId: {
          oneOf: [{ type: "string" }, { type: "null" }],
        },
        runnerId: { type: "string" },
        sourceDigest: { type: "string" },
        variablesDigest: { type: "string" },
        policyDecisionDigest: { type: "string" },
        planDigest: { type: "string" },
        planArtifactDigest: { type: "string" },
        sourceCommit: { type: "string" },
        providerLockDigest: { type: "string" },
        resolvedProviderBindingsDigest: { type: "string" },
      },
      additionalProperties: false,
    },
    RunPolicyReason: {
      type: "object",
      description:
        "Structured, value-free reason a policy blocked a plan or made it wait for approval. Codes and layers are a closed set; clients never parse prose.",
      required: ["code", "layer"],
      properties: {
        code: { enum: [...RUN_POLICY_REASON_CODES] },
        layer: { enum: [...RUN_POLICY_LAYERS] },
        provider: { type: "string" },
        resourceType: { type: "string" },
      },
      additionalProperties: false,
    },
    RunPlanOrigin: {
      description:
        "The change flow that created a plan: a version change to a ref, a rollback to an earlier StateVersion, a configuration change, or an update of the tracked ref. A retry repeats the same flow.",
      oneOf: [
        {
          type: "object",
          required: ["kind", "ref"],
          properties: { kind: { const: "revision" }, ref: { type: "string" } },
          additionalProperties: false,
        },
        {
          type: "object",
          required: ["kind", "stateVersionId"],
          properties: { kind: { const: "rollback" }, stateVersionId: { type: "string" } },
          additionalProperties: false,
        },
        {
          type: "object",
          required: ["kind"],
          properties: { kind: { enum: ["configuration", "update"] } },
          additionalProperties: false,
        },
      ],
    },
    RunChangeSummary: {
      type: "object",
      properties: {
        add: { type: "integer", minimum: 0 },
        change: { type: "integer", minimum: 0 },
        destroy: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    RunPlanResource: {
      type: "object",
      required: ["address", "type", "actions"],
      properties: {
        address: { type: "string" },
        type: { type: "string" },
        actions: {
          type: "array",
          items: { type: "string" },
        },
        scope: {
          type: "object",
          required: ["facts"],
          properties: {
            facts: {
              type: "object",
              additionalProperties: {
                oneOf: [
                  { type: "string" },
                  { type: "number" },
                  { type: "boolean" },
                ],
              },
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    RunResponse: {
      type: "object",
      required: ["run"],
      properties: { run: ref("Run") },
      additionalProperties: false,
    },
    RunCostInfo: {
      type: "object",
      required: [
        "runId",
        "billingMode",
        "estimatedUsdMicros",
        "ratingStatus",
        "blocked",
        "reasons",
      ],
      properties: {
        runId: { type: "string" },
        billingMode: { enum: ["disabled", "showback"] },
        estimatedUsdMicros: {
          type: "integer",
          description:
            "Estimated USD amount for this run in micros. 1 USD = 1,000,000 micros.",
        },
        ratingStatus: {
          enum: ["not_applicable", "rated", "unrated"],
          description:
            "Whether the estimate came from an explicit host rating policy; disabled plans are not_applicable.",
        },
        blocked: { type: "boolean" },
        reasons: { type: "array", items: { type: "string" } },
        extension: {
          type: "object",
          description:
            "Opaque non-secret data supplied by a host billing extension.",
          additionalProperties: true,
        },
      },
      additionalProperties: false,
    },
    RunCostResponse: {
      type: "object",
      required: ["cost"],
      properties: { cost: ref("RunCostInfo") },
      additionalProperties: false,
    },
    RunLogsResponse: {
      type: "object",
      required: ["diagnostics", "auditEvents", "credentialMints"],
      properties: {
        diagnostics: { type: "array", items: ref("RunDiagnostic") },
        auditEvents: { type: "array", items: ref("RunAuditEvent") },
        credentialMints: { type: "array", items: ref("RunCredentialMintEvidence") },
      },
      additionalProperties: false,
    },
    RunCredentialMintEvidence: {
      type: "object",
      required: ["connectionId", "provider", "createdAt", "temporary", "ttlEnforced"],
      properties: {
        connectionId: { type: "string" },
        provider: { type: "string" },
        createdAt: { type: "string" },
        temporary: { type: "boolean" },
        ttlEnforced: { type: "boolean" },
        expiresAt: { type: "string" },
        ttlSeconds: { type: "number" },
        issuer: { type: "string" },
      },
      additionalProperties: false,
    },
    RunEventsResponse: {
      type: "object",
      required: ["auditEvents"],
      properties: {
        auditEvents: { type: "array", items: ref("RunAuditEvent") },
      },
      additionalProperties: false,
    },
    RunGroup: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "type",
        "status",
        "graphJson",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        type: {
          enum: [
            "workspace_update",
            "workspace_drift_check",
            "capsule_install",
            "capsule_update",
            "capsule_destroy",
          ],
        },
        status: {
          enum: [
            "queued",
            "running",
            "waiting_approval",
            "succeeded",
            "failed",
            "cancelled",
          ],
        },
        graphJson: { type: "string" },
        createdAt: { type: "string", format: "date-time" },
        finishedAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    RunGroupResponse: {
      type: "object",
      required: ["runGroup", "runs"],
      properties: {
        runGroup: ref("RunGroup"),
        runs: { type: "array", items: ref("Run") },
      },
      additionalProperties: false,
    },
  };
}

/** Workspace-scoped Activity audit-trail shapes. */
function activitySchemas(): Record<string, Record<string, unknown>> {
  return {
    ActivityEvent: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "action",
        "targetType",
        "targetId",
        "metadata",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        actorId: { type: "string" },
        action: { type: "string" },
        targetType: { type: "string" },
        targetId: { type: "string" },
        runId: { type: "string" },
        metadata: { type: "object", additionalProperties: true },
        createdAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    ListActivityResponse: {
      type: "object",
      required: ["events"],
      properties: {
        events: { type: "array", items: ref("ActivityEvent") },
      },
      additionalProperties: false,
    },
  };
}

/** Backup record / artifact-pointer shapes and StateVersion read wrappers. */
function backupSchemas(): Record<string, Record<string, unknown>> {
  return {
    BackupArtifactPointer: {
      type: "object",
      required: ["ref", "digest", "sizeBytes"],
      properties: {
        ref: { type: "string" },
        digest: { type: "string" },
        sizeBytes: { type: "integer" },
      },
      additionalProperties: false,
    },
    ServiceDataBackupPointer: {
      type: "object",
      required: [
        "ref",
        "digest",
        "sizeBytes",
        "exportedCount",
        "unsupportedCount",
        "missingCount",
      ],
      properties: {
        ref: { type: "string" },
        digest: { type: "string" },
        sizeBytes: { type: "integer" },
        exportedCount: { type: "integer" },
        unsupportedCount: { type: "integer" },
        missingCount: { type: "integer" },
      },
      additionalProperties: false,
    },
    BackupRecord: {
      type: "object",
      required: [
        "id",
        "workspaceId",
        "ref",
        "digest",
        "sizeBytes",
        "createdAt",
      ],
      properties: {
        id: { type: "string" },
        workspaceId: { type: "string" },
        capsuleId: { type: "string" },
        environment: { type: "string" },
        ref: { type: "string" },
        digest: { type: "string" },
        sizeBytes: { type: "integer" },
        stateArchive: ref("BackupArtifactPointer"),
        artifactsManifest: ref("BackupArtifactPointer"),
        serviceData: ref("ServiceDataBackupPointer"),
        createdByRunId: { type: "string" },
        createdAt: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    CreateBackupResponse: {
      type: "object",
      required: ["backup"],
      properties: { backup: ref("BackupRecord") },
      additionalProperties: false,
    },
    ListBackupsResponse: {
      type: "object",
      required: ["backups"],
      properties: {
        backups: { type: "array", items: ref("BackupRecord") },
      },
      additionalProperties: false,
    },
    StateVersionResponse: {
      type: "object",
      required: ["stateVersion"],
      properties: { stateVersion: ref("StateVersion") },
      additionalProperties: false,
    },
  };
}

/** ApproveRun request body. */
function approvalSchemas(): Record<string, Record<string, unknown>> {
  return {
    ApproveRunRequest: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
  };
}

/** Canonical RFC-7807-ish error envelope referenced by every error response. */
function errorSchemas(): Record<string, Record<string, unknown>> {
  return {
    ErrorResponse: {
      type: "object",
      required: ["error"],
      properties: {
        error: {
          type: "object",
          required: ["code", "message", "requestId"],
          properties: {
            code: {
              enum: [
                "invalid_argument",
                "unauthenticated",
                "permission_denied",
                "not_found",
                "failed_precondition",
                "resource_exhausted",
                "not_implemented",
                "unavailable",
                "internal_error",
              ],
            },
            message: { type: "string" },
            requestId: { type: "string" },
            details: {},
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  };
}
