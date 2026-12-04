import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { GeneratedRoot, OperatorModule, RunWorkspace } from "./types.ts";
import { assertDirectory, assertRealPathInsideSourceRoot } from "./util.ts";
import { assertSafeRelativePath } from "./policy.ts";
import { workspaceForRun, writeModuleInfo } from "./artifacts.ts";

// Fresh per-run workspace for a generated-root plan. Preserve a SourceSnapshot
// archive already restored by the DO under /work/source; only the
// generated-root subtree is recreated.
export async function prepareGeneratedRootWorkspace(
  runId: string,
): Promise<RunWorkspace> {
  const workspace = workspaceForRun(runId);
  await mkdir(workspace.root, { recursive: true });
  await rm(workspace.generatedRootDir, { recursive: true, force: true });
  await mkdir(workspace.generatedRootDir, { recursive: true });
  await writeModuleInfo(workspace, workspace.generatedRootDir);
  return workspace;
}

// Writes the generated root module files and copies a child module into
// ./module so the generated root's `source = "./module"`
// resolves. For Git-sourced Capsules it is the restored SourceSnapshot module.
export async function materializeGeneratedRootFromModule(
  workspace: RunWorkspace,
  moduleDir: string,
  generatedRoot: GeneratedRoot,
): Promise<void> {
  await mkdir(workspace.generatedRootDir, { recursive: true });
  await rm(workspace.childModuleDir, { recursive: true, force: true });
  await assertDirectory(moduleDir, "child module directory");
  await cp(moduleDir, workspace.childModuleDir, {
    recursive: true,
  });
  for (const [name, content] of Object.entries(generatedRoot.files)) {
    await writeFile(join(workspace.generatedRootDir, name), content);
  }
  // Re-assert the state moduleDir after a restore-only path created the dir.
  await writeModuleInfo(workspace, workspace.generatedRootDir);
}

export async function materializeGeneratedRootFromFiles(
  workspace: RunWorkspace,
  generatedRoot: GeneratedRoot,
  operatorModule: OperatorModule,
): Promise<void> {
  if (operatorModule.files.length === 0) {
    throw new Error("operatorModule.files must be a non-empty array");
  }
  await mkdir(workspace.generatedRootDir, { recursive: true });
  await rm(workspace.childModuleDir, { recursive: true, force: true });
  await mkdir(workspace.childModuleDir, { recursive: true });
  for (const file of operatorModule.files) {
    assertSafeRelativePath(file.path, "operatorModule.files[].path");
    const target = resolve(workspace.childModuleDir, file.path);
    await mkdir(dirname(target), { recursive: true });
    await assertRealPathInsideSourceRoot(
      dirname(target),
      workspace.childModuleDir,
      "generated root child module file directory",
    );
    await writeFile(target, file.text);
  }
  for (const [name, content] of Object.entries(generatedRoot.files)) {
    await writeFile(join(workspace.generatedRootDir, name), content);
  }
  await writeModuleInfo(workspace, workspace.generatedRootDir);
}
