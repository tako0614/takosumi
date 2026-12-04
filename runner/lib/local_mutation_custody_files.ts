import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RUN_ROOT } from "./constants.ts";

/** Filesystem ownership and durability checks for private local mutation records. */
const MAX_RECORD_BYTES = 16 * 1024;

/** Private test seam for a failed custody fsync; production always uses real fsync. */
export type LocalMutationSyncFault = (
  step: "file" | "directory",
  path: string,
) => void | Promise<void>;

export function custodyDirectory(runRoot = RUN_ROOT): string {
  return join(runRoot, ".mutation-custody");
}

export async function ensureCustodyDirectory(
  create: boolean,
  runRoot = RUN_ROOT,
  sync = syncDirectory,
): Promise<boolean> {
  const root = custodyDirectory(runRoot);
  if (create) {
    const runRootParent = dirname(runRoot);
    let parentInfo;
    try {
      parentInfo = await lstat(runRootParent);
    } catch (error) {
      if (isErrno(error, "ENOENT")) {
        throw new Error("local mutation run root parent must already exist");
      }
      throw error;
    }
    // Do not let recursive mkdir create an unbounded ancestor chain whose
    // directory entries cannot all be made durable here. Permit secure
    // owner-controlled parents and sticky shared roots such as /tmp.
    if (
      !parentInfo.isDirectory() ||
      ((parentInfo.mode & 0o022) !== 0 && (parentInfo.mode & 0o1000) === 0)
    ) {
      throw new Error(
        "local mutation run root parent is not a trusted directory",
      );
    }
    await mkdir(runRoot, { recursive: true, mode: 0o700 });
    const parent = await lstat(runRoot);
    if (
      !parent.isDirectory() ||
      parent.uid !== process.getuid?.() ||
      (parent.mode & 0o022) !== 0
    ) {
      throw new Error(
        "local mutation run root is not owned or writable only by owner",
      );
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    // The first claim is not durable if its newly created directory entry can
    // disappear after a crash, even when the claim file and custody dir sync.
    // Another process may create either directory after this process checks
    // but before it calls mkdir. Always sync both parent entries before any
    // claim is acknowledged, regardless of which process observed creation.
    await sync(dirname(runRoot));
    await sync(runRoot);
  }
  let info;
  try {
    info = await stat(root);
  } catch (error) {
    if (!create && isErrno(error, "ENOENT")) return false;
    throw error;
  }
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  ) {
    throw new Error("local mutation custody directory is not private");
  }
  const handle = await open(
    root,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  await handle.close();
  return true;
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readBounded(
  path: string,
  allowLinkedTemporary = false,
): Promise<unknown | undefined> {
  let file;
  try {
    file = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      (stat.nlink !== 1 && !(allowLinkedTemporary && stat.nlink === 2)) ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > MAX_RECORD_BYTES
    )
      return undefined;
    const bytes = new Uint8Array(MAX_RECORD_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    if (offset > MAX_RECORD_BYTES) return undefined;
    return JSON.parse(
      new TextDecoder().decode(bytes.subarray(0, offset)),
    ) as unknown;
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

export function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

export async function createExclusive(
  path: string,
  value: unknown,
  syncFault?: LocalMutationSyncFault,
): Promise<boolean> {
  const bytes = new TextEncoder().encode(`${JSON.stringify(value)}\n`);
  if (bytes.byteLength > MAX_RECORD_BYTES)
    throw new Error("local mutation custody record too large");
  let file;
  try {
    file = await open(
      path,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (isErrno(error, "EEXIST")) return false;
    throw error;
  }
  try {
    await file.writeFile(bytes);
    await syncFault?.("file", path);
    await file.sync();
  } finally {
    await file.close();
  }
  const directory = await open(
    custodyDirectory(),
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    await syncFault?.("directory", path);
    await directory.sync();
  } finally {
    await directory.close();
  }
  return true;
}

/** A visible record is not durable authority after an uncertain prior fsync. */
export async function readDurable(
  path: string,
  syncFault?: LocalMutationSyncFault,
  allowLinkedTemporary = false,
): Promise<unknown | undefined> {
  const before = await readBounded(path, allowLinkedTemporary);
  if (before === undefined) return undefined;
  try {
    const file = await open(
      path,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() ||
        (info.nlink !== 1 && !(allowLinkedTemporary && info.nlink === 2)) ||
        info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
        return undefined;
      await syncFault?.("file", path);
      await file.sync();
    } finally {
      await file.close();
    }
    await syncFault?.("directory", path);
    await syncDirectory(dirname(path));
    const after = await readBounded(path, allowLinkedTemporary);
    return JSON.stringify(before) === JSON.stringify(after) ? after : undefined;
  } catch {
    return undefined;
  }
}

export async function occupied(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}
