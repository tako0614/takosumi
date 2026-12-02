/**
 * Connection-management facade (provider credential registration; Phase 1A).
 *
 * A thin collaborator pulled out of `OpenTofuController`: the write +
 * test + mint methods delegate to the injected {@link ConnectionVault} (guarded
 * by a single `not_implemented` check when no Vault is wired), and the read
 * methods project the {@link ProviderConnectionStore} Connection rows (never
 * secret values). The controller holds one instance and re-exposes these on its
 * public API unchanged, so the `/api` connection route layer keeps calling the
 * controller surface. The run-execution path keeps its own direct Vault handle
 * for per-phase credential mint; this facade only owns the Connection lifecycle.
 */

import type {
  ProviderConnection,
  ConnectionResponse,
  CreateConnectionRequest,
  ListConnectionsResponse,
  TestConnectionResponse,
} from "@takosumi/internal/deploy-control-api";
import type { PageParams } from "takosumi-contract/pagination";
import type { ConnectionVault } from "../../adapters/vault/mod.ts";
import type { RecordActivityInput } from "../activity/mod.ts";
import type { ProviderConnectionStore } from "../connections/store.ts";
import type { WorkspaceManagementAuthority } from "../workspaces/management_admission.ts";
import {
  mapVaultError,
  OpenTofuControllerError,
  requireNonEmptyString,
} from "./errors.ts";

/** Connection reads only; writes and credential tests remain Vault operations. */
type ConnectionReadStore = Pick<
  ProviderConnectionStore,
  "listConnectionsPage" | "listOperatorConnections" | "getConnection"
>;

/**
 * Collaborator owning the Connection lifecycle. When `vault` is absent the
 * write / test / mint methods throw `not_implemented`, matching the prior inline
 * `#requireVault()` behavior; the read methods stay available (they only touch
 * the store).
 */
export class ConnectionManagement {
  readonly #store: ConnectionReadStore;
  readonly #vault?: ConnectionVault;

  constructor(store: ConnectionReadStore, vault?: ConnectionVault) {
    this.#store = store;
    this.#vault = vault;
  }

  async createConnection(
    request: CreateConnectionRequest,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority | undefined,
    actorAccountId: string | null,
  ): Promise<ConnectionResponse> {
    const vault = this.#requireVault();
    try {
      const connection = await vault.register(
        request,
        expectedWorkspaceManagementAuthority,
        actorAccountId,
      );
      return { connection };
    } catch (error) {
      throw mapVaultError(error);
    }
  }

  async listConnections(
    workspaceId: string,
    params?: PageParams,
  ): Promise<ListConnectionsResponse> {
    requireNonEmptyString(workspaceId, "workspaceId");
    const { items, nextCursor } = await this.#store.listConnectionsPage(
      workspaceId,
      params ?? {},
    );
    return {
      connections: items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  /**
   * Lists instance-wide `operator`-scoped Connections (spec §30 `GET
   * /api/connections` with `?workspaceId` omitted). Never includes secret values.
   */
  async listOperatorConnections(): Promise<ListConnectionsResponse> {
    return { connections: await this.#store.listOperatorConnections() };
  }

  async getConnection(connectionId: string): Promise<ProviderConnection> {
    requireNonEmptyString(connectionId, "connectionId");
    const connection = await this.#store.getConnection(connectionId);
    if (!connection) {
      throw new OpenTofuControllerError(
        "not_found",
        `connection ${connectionId} not found`,
      );
    }
    return connection;
  }

  async testConnection(
    connectionId: string,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority | undefined,
    actorAccountId: string | null,
  ): Promise<TestConnectionResponse> {
    const vault = this.#requireVault();
    requireNonEmptyString(connectionId, "connectionId");
    try {
      return await vault.test(
        connectionId,
        expectedWorkspaceManagementAuthority,
        actorAccountId,
      );
    } catch (error) {
      throw mapVaultError(error);
    }
  }

  async deleteConnection(
    connectionId: string,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority | undefined,
    actorAccountId: string | null,
  ): Promise<boolean> {
    const vault = this.#requireVault();
    requireNonEmptyString(connectionId, "connectionId");
    try {
      return await vault.revoke(
        connectionId,
        expectedWorkspaceManagementAuthority,
        actorAccountId,
      );
    } catch (error) {
      throw mapVaultError(error);
    }
  }

  #requireVault(): ConnectionVault {
    if (!this.#vault) {
      throw new OpenTofuControllerError(
        "not_implemented",
        "connection vault is not configured",
      );
    }
    return this.#vault;
  }
}

/** Project a Connection revocation into its Workspace Activity. */
export function connectionRevokedActivity(
  workspaceId: string,
  actorId: string,
  connection: ProviderConnection,
): RecordActivityInput {
  return {
    workspaceId,
    actorId,
    action: "connection.revoked",
    targetType: "connection",
    targetId: connection.id,
    metadata: {
      provider: connection.provider,
      ...(connection.credentialRecipe
        ? {
            recipeId: connection.credentialRecipe.id,
            recipeAuthMode: connection.credentialRecipe.authMode,
          }
        : {}),
      ...(connection.kind ? { kind: connection.kind } : {}),
      scope: connection.scope,
    },
  };
}
