import { hasCredentialQueryParams } from "takosumi-contract";
import type { CapsuleAppLinkedApp } from "takosumi-contract/capsules";
import type { Capsule, InstallConfig } from "takosumi-contract/install-configs";
import { installDisplayName } from "./install-names.ts";

interface InstallConfigReader {
  getInstallConfig(id: string): Promise<InstallConfig>;
}

/** Value-free display metadata of the app at the other end of a link. */
export async function linkedAppDisplay(
  readInstallConfigPort: () => InstallConfigReader,
  app: Capsule,
): Promise<CapsuleAppLinkedApp> {
  const config = await readInstallConfigPort().getInstallConfig(app.installConfigId);
  const iconUrl = safeImageUrl(config.store?.iconUrl);
  const displayName = installDisplayName(app.name, config);
  return {
    capsuleId: app.id,
    name: app.name,
    ...(displayName ? { displayName } : {}),
    ...(iconUrl ? { iconUrl } : {}),
  };
}

export function safeImageUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    if (hasCredentialQueryParams(url.searchParams)) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
