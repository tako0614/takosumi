import { sha256Text } from "./encoding.ts";

export const mergeBrowserCookie = "__Host-takosumi-merge-browser";

export function identityMergeBrowserBindingHash(value: string): Promise<string> {
  return sha256Text(`merge-browser:${value}`);
}

export function identityMergeAddressDigest(address: string): Promise<string> {
  return sha256Text(`identity-merge-address:${address}`);
}

export function readMergeBrowserCookie(request: Request): string | undefined {
  const values = (request.headers.get("cookie") ?? "")
    .split(";")
    .map((v) => v.trim())
    .filter((v) => v.startsWith(`${mergeBrowserCookie}=`));
  if (values.length !== 1) return undefined;
  const value = values[0]!.slice(mergeBrowserCookie.length + 1);
  return /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export async function readIdentityMergeBrowserBindingHash(
  request: Request,
): Promise<string | undefined> {
  const value = readMergeBrowserCookie(request);
  return value ? await identityMergeBrowserBindingHash(value) : undefined;
}
