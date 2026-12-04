import type { Capsule, Interface, InterfaceBinding, InterfaceLink } from "takosumi-contract";
import { InterfaceServiceError } from "./blueprint_validation.ts";
import { bindingServesRuntimeConsumer, type InterfaceRuntimeConsumer } from "./runtime_consumer_policy.ts";
import type { InterfaceBindingStore, InterfaceLinkStore } from "./stores.ts";

interface RuntimeBindingReadbackOptions {
  readonly getBindings: () => Pick<InterfaceBindingStore, "listByInterface">;
  readonly getLinks: () => Pick<InterfaceLinkStore, "get" | "getCurrent">;
  readonly capsules?: { getCapsule(id: string): Promise<Capsule> };
  readonly isMissingInterfaceOwner: (error: unknown) => boolean;
}

interface BindingReadCache {
  readonly links: Map<string, InterfaceLink | undefined>;
  readonly capsules: Map<string, Capsule | undefined>;
}

/** Reads current Link and Binding evidence for a runtime Principal. */
export function createRuntimeBindingReadback({
  getBindings,
  getLinks,
  capsules,
  isMissingInterfaceOwner,
}: RuntimeBindingReadbackOptions) {
  async function linkProviderAvailable(
    link: InterfaceLink,
    iface: Interface,
    workspaceId: string,
    capsuleCache?: Map<string, Capsule | undefined>,
  ): Promise<boolean> {
    if (
      iface.metadata.workspaceId !== workspaceId ||
      iface.metadata.id !== link.providerInterfaceId ||
      iface.metadata.ownerRef.kind !== "Capsule" ||
      iface.metadata.ownerRef.id !== link.providerCapsuleId ||
      iface.status.phase !== "Resolved" ||
      iface.status.observedGeneration !== iface.metadata.generation ||
      iface.status.resolvedRevision < 1 ||
      iface.spec.type !== link.interface.type ||
      iface.spec.version !== link.interface.version
    ) return false;
    if (capsules) {
      let consumer: Capsule;
      let provider: Capsule;
      try {
        const getCapsule = async (id: string): Promise<Capsule> => {
          if (capsuleCache?.has(id)) {
            const cached = capsuleCache.get(id);
            if (!cached) throw new InterfaceServiceError("not_found", "Capsule not found");
            return cached;
          }
          const capsule = await capsules!.getCapsule(id);
          capsuleCache?.set(id, capsule);
          return capsule;
        };
        [consumer, provider] = await Promise.all([
          getCapsule(link.consumerCapsuleId),
          getCapsule(link.providerCapsuleId),
        ]);
      } catch (error) {
        if (isMissingInterfaceOwner(error)) return false;
        throw error;
      }
      if (
        consumer.workspaceId !== workspaceId ||
        provider.workspaceId !== workspaceId ||
        !["active", "stale"].includes(consumer.status) ||
        !["active", "stale"].includes(provider.status)
      ) return false;
    }
    return true;
  }

  async function bindingLinkActive(
    binding: InterfaceBinding,
    iface: Interface,
    permission?: string,
    cache?: BindingReadCache,
  ): Promise<boolean> {
    const source = binding.metadata.materializedFrom;
    if (source?.source !== "capsule_required_interface") return true;
    const lookupKey = source.linkId ?? `legacy:${source.capsuleId}:${source.requirementKey}`;
    let link = cache?.links.get(lookupKey);
    if (!cache?.links.has(lookupKey)) {
      link = source.linkId
        ? await getLinks().get(source.linkId)
        : await getLinks().getCurrent({
          consumerCapsuleId: source.capsuleId,
          requirementKey: source.requirementKey,
        });
      cache?.links.set(lookupKey, link);
    }
    return !!link &&
      link.state === "active" &&
      link.providerInterfaceId === iface.metadata.id &&
      link.providerCapsuleId === iface.metadata.ownerRef.id &&
      link.consumerCapsuleId === source.capsuleId &&
      link.requirementKey === source.requirementKey &&
      link.interface.type === source.interfaceType &&
      link.interface.version === source.interfaceVersion &&
      link.deliveryType === binding.spec.delivery.type &&
      (permission
        ? (link.requestedPermissions.includes(permission) && link.approvedPermissions.includes(permission))
        : binding.spec.permissions.every((granted) =>
          link.requestedPermissions.includes(granted) && link.approvedPermissions.includes(granted))) &&
      await linkProviderAvailable(link, iface, binding.metadata.workspaceId, cache?.capsules);
  }

  async function principalBindings(
    iface: Interface,
    subjectId: string,
    permission: string,
    consumer?: InterfaceRuntimeConsumer,
  ): Promise<readonly InterfaceBinding[]> {
    if (iface.status.phase !== "Resolved") return [];
    const bindings = (
      await getBindings().listByInterface(iface.metadata.id)
    ).filter(
      (binding) =>
        binding.spec.subjectRef.kind === "Principal" &&
        binding.spec.subjectRef.id === subjectId &&
        binding.spec.permissions.includes(permission) &&
        binding.status.phase === "Ready" &&
        binding.status.observedInterfaceRevision ===
          iface.status.resolvedRevision,
    );
    const accepted: InterfaceBinding[] = [];
    // This cache lives only for this read. The post-issuer authority check uses
    // fresh storage reads, so revocations during credential issuance still win.
    const cache = {
      links: new Map<string, InterfaceLink | undefined>(),
      capsules: new Map<string, Capsule | undefined>(),
    };
    for (const binding of bindings) {
      if (consumer !== undefined && !bindingServesRuntimeConsumer(binding, iface, consumer)) continue;
      if (await bindingLinkActive(binding, iface, permission, cache)) accepted.push(binding);
    }
    return accepted;
  }

  return { linkProviderAvailable, bindingLinkActive, principalBindings };
}
