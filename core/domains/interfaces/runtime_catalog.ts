import type { Interface } from "takosumi-contract/interfaces";
import type { Page, PageParams } from "takosumi-contract/pagination";
import {
  hasUnownedCapsuleOutput,
  InterfaceServiceError,
  requireText,
  validatePermissionToken,
  validateToken,
} from "./blueprint_validation.ts";
import type { InterfaceRuntimeConsumer } from "./runtime_consumer_policy.ts";
import type { InterfaceListFilter, InterfaceStores } from "./stores.ts";

export function normalizeInterfaceListFilter(
  filter: InterfaceListFilter,
): InterfaceListFilter {
  const workspaceId = requireText(filter.workspaceId, "workspaceId");
  if (filter.type !== undefined) validateToken(filter.type, "type");
  if (filter.ownerId !== undefined && filter.ownerIds !== undefined) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "ownerId and ownerIds are mutually exclusive",
    );
  }
  if (filter.ownerIds !== undefined) {
    if (filter.ownerIds.length > 50) {
      throw new InterfaceServiceError(
        "invalid_argument",
        "ownerIds cannot contain more than 50 entries",
      );
    }
    for (const ownerId of filter.ownerIds) requireText(ownerId, "ownerId");
  }
  if (
    filter.limit !== undefined &&
    (!Number.isSafeInteger(filter.limit) ||
      filter.limit < 1 ||
      filter.limit > 1000)
  ) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "limit must be an integer between 1 and 1000",
    );
  }
  return {
    ...filter,
    workspaceId,
    ...(filter.type !== undefined ? { type: filter.type.trim() } : {}),
  };
}

export async function readAuthorizedInterfacePage(
  stores: Pick<InterfaceStores, "authorized">,
  filter: InterfaceListFilter,
  subjectId: string,
  permission: string,
  params: PageParams,
  uiSurfaceCandidates: boolean,
  capsuleId?: string,
  consumer?: InterfaceRuntimeConsumer,
): Promise<Page<Interface>> {
  if (consumer) requireText(consumer.capsuleId, "consumer.capsuleId");
  const normalizedFilter = normalizeInterfaceListFilter({
    ...filter,
    limit: undefined,
  });
  const normalizedSubject = requireText(subjectId, "subjectId");
  validatePermissionToken(permission, "permission");
  const normalizedPermission = permission.trim();
  const normalizedCapsuleId =
    capsuleId === undefined ? undefined : requireText(capsuleId, "capsuleId");
  const page = await stores.authorized.listPage({
    filter: normalizedFilter,
    subjectId: normalizedSubject,
    permission: normalizedPermission,
    params,
    ...(uiSurfaceCandidates ? { uiSurfaceCandidates: true } : {}),
    ...(normalizedCapsuleId ? { capsuleId: normalizedCapsuleId } : {}),
    ...(consumer ? { consumer } : {}),
  });
  return projectAuthorizedInterfacePage(page);
}

/**
 * Start the Workspace-free read and return the store's Promise. The service
 * awaits this same read before applying the catalog projection.
 */
export function queryAuthorizedInterfacePageAcrossPartitions(
  stores: Pick<InterfaceStores, "authorized">,
  filter: Omit<InterfaceListFilter, "workspaceId" | "ownerIds" | "limit">,
  subjectId: string,
  permission: string,
  params: PageParams,
  consumer: InterfaceRuntimeConsumer,
): Promise<Page<Interface>> {
  requireText(consumer.capsuleId, "consumer.capsuleId");
  if (filter.type !== undefined) validateToken(filter.type, "type");
  const normalizedSubject = requireText(subjectId, "subjectId");
  validatePermissionToken(permission, "permission");
  return stores.authorized.listPage({
    filter: {
      ...filter,
      ...(filter.type !== undefined ? { type: filter.type.trim() } : {}),
    },
    subjectId: normalizedSubject,
    permission: permission.trim(),
    params,
    consumer,
  });
}

export function projectAuthorizedInterfacePage(
  page: Page<Interface>,
): Page<Interface> {
  return {
    ...page,
    items: page.items.filter(
      (iface) =>
        !hasUnownedCapsuleOutput(iface.metadata.ownerRef, iface.spec),
    ),
  };
}
