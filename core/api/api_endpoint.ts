/**
 * Unified auth vocabulary shared by capabilities + OpenAPI. The previous code
 * had two divergent enums (capabilities invented `metrics-token`; OpenAPI used
 * the `metrics-scrape` `x-takos-auth` value). This is the single canonical set.
 */
export type ApiEndpointAuth =
  | "none"
  | "internal-service"
  | "inventory-bearer"
  | "deploy-control-token"
  | "metrics-scrape";

export type ApiEndpointMethod =
  "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * OpenAPI-specific wiring for an endpoint. Lives next to the shared fields so
 * the OpenAPI document and capabilities never enumerate endpoints separately.
 */
interface ApiEndpointOpenApi {
  /** Response schema component name for the success status. */
  readonly okSchema: string;
  readonly okStatus?: "200" | "201" | "202" | "204";
  /** Additional success statuses that return the same response schema. */
  readonly alternateOkStatuses?: readonly ("200" | "201" | "202")[];
  /** Request body schema component name (`application/json`). */
  readonly requestSchema?: string;
  /** Explicit request body object (e.g. multipart upload). */
  readonly requestBody?: Record<string, unknown>;
  readonly query?: readonly string[];
  readonly pathParams?: readonly string[];
  /**
   * The route is kept only to answer `410` with a typed retired error code.
   * The operation is marked deprecated and documents `410` instead of a
   * success response.
   */
  readonly retired?: true;
  /**
   * Fully custom OpenAPI operation. When present the derived builder uses it
   * verbatim instead of synthesizing one from the fields above (used by the
   * Prometheus `/metrics` exposition endpoint which has a non-JSON response).
   */
  readonly customOperation?: Record<string, unknown>;
}

export interface ApiEndpoint {
  readonly method: ApiEndpointMethod;
  /** Hono-style route path (uses `:param` for path parameters). */
  readonly path: string;
  readonly summary: string;
  readonly auth: ApiEndpointAuth;
  readonly operationId: string;
  /**
   * Compatibility/RPC routes can be mounted without being advertised through
   * `/capabilities` or `/openapi.json`. All `/internal/v1/*` routes are also
   * suppressed from published inventory regardless of this flag.
   */
  readonly discoverable?: boolean;
  /** Primary OpenAPI tag for the endpoint (defaults to the family `id`). */
  readonly tag?: string;
  readonly openapi: ApiEndpointOpenApi;
}
