import type { OidcClientRegistration } from "./auth-options.ts";
import type { AccountsStore, OidcClientAuthMethod } from "./store.ts";

export type ResolvedOidcClient = {
  profile?: "shared-account";
  enabled?: boolean;
  clientId: string;
  capsuleId?: string;
  namespacePath?: string;
  issuerUrl?: string;
  redirectUris: readonly string[];
  allowedScopes?: readonly string[];
  subjectMode?: "pairwise";
  tokenEndpointAuthMethod: OidcClientAuthMethod;
  clientSecret?: string;
  clientSecretHash?: string;
  consent?: "always";
  displayName?: string;
};

export async function resolveOidcClient(input: {
  clientId: string;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  store: AccountsStore;
}): Promise<ResolvedOidcClient | undefined> {
  const staticClient = input.clients.get(input.clientId);
  if (staticClient) {
    if (staticClient.profile === "shared-account") {
      if (staticClient.enabled !== true) {
        await input.store.revokeHostedOidcClientGrants?.(staticClient.clientId,Date.now());
        return undefined;
      }
      if (!input.store.isHostedOidcClientRevoked || await input.store.isHostedOidcClientRevoked(staticClient.clientId)) return undefined;
    }
    return {
      clientId: staticClient.clientId,
      profile: staticClient.profile,
      enabled: staticClient.enabled,
      clientSecretHash: staticClient.clientSecretHash,
      redirectUris: staticClient.redirectUris,
      allowedScopes: staticClient.allowedScopes,
      tokenEndpointAuthMethod:
        staticClient.tokenEndpointAuthMethod ??
        (staticClient.clientSecret ? "client_secret_post" : "none"),
      clientSecret: staticClient.clientSecret,
      ...(staticClient.consent === "always"
        ? {
            consent: "always" as const,
            displayName: staticClient.displayName ?? staticClient.clientId,
          }
        : {}),
    };
  }
  const dynamicClient = await input.store.findOidcClient(input.clientId);
  if (!dynamicClient) return undefined;
  return {
    clientId: dynamicClient.clientId,
    capsuleId: dynamicClient.capsuleId,
    namespacePath: dynamicClient.namespacePath,
    issuerUrl: dynamicClient.issuerUrl,
    redirectUris: dynamicClient.redirectUris,
    allowedScopes: dynamicClient.allowedScopes,
    subjectMode: dynamicClient.subjectMode,
    tokenEndpointAuthMethod: dynamicClient.tokenEndpointAuthMethod,
    clientSecretHash: dynamicClient.clientSecretHash,
  };
}
