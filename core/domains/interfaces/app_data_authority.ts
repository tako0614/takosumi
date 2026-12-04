import {
  INTERFACE_APP_DATA_CONTRACT,
  INTERFACE_APP_DATA_DELIVERY,
  type InterfaceAppDataAuthority,
} from "takosumi-contract/interfaces";
import type { AppAccess, AppAccessResolver } from "takosumi-contract/app-access";
import type { Capsule, Interface, InterfaceBinding } from "takosumi-contract";
import { stableJsonDigest } from "../../shared/runtime/digest.ts";
import type { AppOwnershipStore } from "../app-ownership/store.ts";
import { InterfaceServiceError } from "./blueprint_validation.ts";
import type { InterfaceLinkStore } from "./stores.ts";

interface AppDataAuthorityReaderOptions {
  readonly appAccess?: Pick<AppAccessResolver, "resolveAppAccess">;
  readonly appOwnership?: Pick<AppOwnershipStore, "getOwnership">;
  readonly capsules?: { getCapsule(id: string): Promise<Capsule> };
  readonly getLinks: () => Pick<InterfaceLinkStore, "getCurrent">;
  readonly bindingLinkActive: (
    binding: InterfaceBinding,
    iface: Interface,
    permission: string,
  ) => Promise<boolean>;
}

/** Reads current app ownership and Link evidence for app-data consent and access. */
export function createAppDataAuthorityReader({
  appAccess,
  appOwnership,
  capsules,
  getLinks,
  bindingLinkActive,
}: AppDataAuthorityReaderOptions) {
  async function verifiedAppAccess(
    capsuleId: string,
    accountSubject: string,
  ): Promise<AppAccess | undefined> {
    if (!appOwnership || !appAccess || !capsules) return undefined;
    const before = await appOwnership.getOwnership(capsuleId);
    const access = await appAccess.resolveAppAccess(accountSubject, capsuleId);
    const after = await appOwnership.getOwnership(capsuleId);
    const capsule = await capsules.getCapsule(capsuleId);
    if (
      !before || !after || !access ||
      capsule.id !== capsuleId || before.capsuleId !== capsuleId || after.capsuleId !== capsuleId ||
      !["active", "stale"].includes(capsule.status) ||
      (capsule.uninstall && capsule.uninstall.phase !== "cancelled") ||
      before.managementState !== "active" || after.managementState !== "active" ||
      before.ownerAccountId !== after.ownerAccountId || before.ownershipEpoch !== after.ownershipEpoch ||
      access.capsuleId !== capsuleId || access.ownerAccountId !== after.ownerAccountId ||
      access.ownershipEpoch !== after.ownershipEpoch ||
      !Number.isSafeInteger(after.ownershipEpoch) || after.ownershipEpoch < 0 ||
      (access.role !== "owner" && access.role !== "member")
    ) return undefined;
    return access;
  }

  async function readProviderConsent(
    providerCapsuleId: string,
    accountSubject: string,
  ): Promise<{
    readonly contract: typeof INTERFACE_APP_DATA_CONTRACT;
    readonly providerOwnershipEpoch: number;
  } | undefined> {
    const access = await verifiedAppAccess(providerCapsuleId, accountSubject);
    return access
      ? { contract: INTERFACE_APP_DATA_CONTRACT, providerOwnershipEpoch: access.ownershipEpoch }
      : undefined;
  }

  async function readCurrentAuthority(
    iface: Interface,
    binding: InterfaceBinding,
    permission: string,
    consumerCapsuleId: string,
    accountSubject: string,
  ): Promise<InterfaceAppDataAuthority> {
    const deny = (): never => {
      throw new InterfaceServiceError("not_found", "App-data authority not found");
    };
    if (
      !appAccess || !appOwnership || !capsules || iface.metadata.ownerRef.kind !== "Capsule" ||
      binding.spec.delivery.type !== INTERFACE_APP_DATA_DELIVERY
    ) return deny();
    const source = binding.metadata.materializedFrom;
    if (
      source?.source !== "capsule_required_interface" ||
      !source.linkId ||
      source.capsuleId !== consumerCapsuleId
    ) return deny();
    const link = await getLinks().getCurrent({ consumerCapsuleId, requirementKey: source.requirementKey });
    if (
      !link || link.id !== source.linkId || link.state !== "active" || !link.approval ||
      link.deliveryType !== INTERFACE_APP_DATA_DELIVERY ||
      link.providerInterfaceId !== iface.metadata.id ||
      link.providerCapsuleId !== iface.metadata.ownerRef.id ||
      !(await bindingLinkActive(binding, iface, permission))
    ) return deny();
    const access = await verifiedAppAccess(consumerCapsuleId, accountSubject);
    const provider = await appOwnership.getOwnership(iface.metadata.ownerRef.id);
    const consent = link.approval.appDataAuthority;
    if (
      !access || !provider ||
      provider.capsuleId !== iface.metadata.ownerRef.id || provider.managementState !== "active" ||
      !Number.isSafeInteger(provider.ownershipEpoch) || provider.ownershipEpoch < 0 ||
      consent?.contract !== INTERFACE_APP_DATA_CONTRACT ||
      consent.providerOwnershipEpoch !== provider.ownershipEpoch
    ) return deny();
    const namespace = await stableJsonDigest({
      contract: INTERFACE_APP_DATA_CONTRACT,
      consumerCapsuleId,
      providerInterfaceId: iface.metadata.id,
    });
    return {
      contract: INTERFACE_APP_DATA_CONTRACT,
      namespace_id: `appd_${namespace.slice("sha256:".length)}`,
      consumer_capsule_id: consumerCapsuleId,
      provider_capsule_id: iface.metadata.ownerRef.id,
      ownership_epoch: access.ownershipEpoch,
      provider_ownership_epoch: provider.ownershipEpoch,
      app_role: access.role,
      interface_link_id: link.id,
      interface_link_generation: link.generation,
      interface_binding_generation: binding.metadata.generation,
      interface_generation: iface.metadata.generation,
    };
  }

  return { readProviderConsent, readCurrentAuthority };
}
