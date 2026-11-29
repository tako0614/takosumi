import { readFile } from "node:fs/promises";
import process from "node:process";
import {
  booleanOption,
  optionalStringOption,
  parseOptions,
} from "./cli-options.ts";
import {
  connectionsCreateHelpText,
  connectionsHelpText,
  connectionsListHelpText,
  connectionsRevokeHelpText,
  connectionsShowHelpText,
  connectionsTestHelpText,
  isJapaneseCli,
} from "./cli-help.ts";
import { isRecord, parseJson, stringValue } from "./cli-util.ts";
import type { CliIo } from "./cli-io.ts";
import {
  type CliOptions,
  deployControlApiBase,
  DeployControlApiError,
  requestDeployControlApi,
} from "./cli-deploy-control-api.ts";
import { MAX_APP_OBSERVATION_MS, withinAppObservation } from "./cli-app-update-commands.ts";
import {
  CONNECTIONS_PATH,
  CONNECTION_PATH,
  CONNECTION_TEST_PATH,
  type CreateConnectionFile,
} from "takosumi-contract/connections";

export async function runConnections(
  args: string[],
  io: CliIo,
): Promise<number> {
  const [command, ...rest] = args;
  if (!command || command === "--help" || command === "-h") {
    io.stdout(connectionsHelpText());
    return 0;
  }
  if (command === "list") return await runConnectionsList(rest, io);
  if (command === "show") return await runConnectionCheck("show", rest, io);
  if (command === "create") return await runConnectionsCreate(rest, io);
  if (command === "test") return await runConnectionsTest(rest, io);
  if (command === "revoke") return await runConnectionsRevoke(rest, io);
  io.stderr(`Unknown connections command: ${command}`);
  io.stderr(connectionsHelpText());
  return 2;
}

function connectionObservationTimeout(options: CliOptions, io: CliIo): number | undefined {
  const value = options.timeoutMs;
  const timeoutMs = value === undefined ? MAX_APP_OBSERVATION_MS : Number(value);
  if (value === true || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_APP_OBSERVATION_MS) {
    io.stderr(isJapaneseCli()
      ? "--timeout-ms には 1〜120000 の整数を指定してください。"
      : "--timeout-ms must be an integer between 1 and 120000");
    return undefined;
  }
  return timeoutMs;
}

async function observeConnectionRequest(
  command: "show" | "test",
  connectionId: string,
  options: CliOptions,
  timeoutMs: number,
): Promise<unknown> {
  const url = deployControlApiBase(options);
  const test = command === "test";
  const path = test ? CONNECTION_TEST_PATH(connectionId) : CONNECTION_PATH(connectionId);
  let responseStatus: number | undefined;
  try {
    const response = await withinAppObservation(timeoutMs, (signal) => requestDeployControlApi({
      path,
      options: { ...options, url },
      ...(test ? { method: "POST", body: {} } : {}),
      redirect: "error",
      signal,
      onResponseStatus: (status) => {
        if (!signal.aborted) responseStatus = status;
      },
    }));
    if (test) {
      const status = isRecord(response) ? response.status : undefined;
      if (status !== "verified" && status !== "pending" && status !== "expired") {
        throw new Error("Connection test response is missing a valid status.");
      }
    }
    return response;
  } catch (error) {
    const status = error instanceof DeployControlApiError ? error.status : responseStatus;
    const diagnostic = error instanceof DeployControlApiError ? error.message
      : status !== undefined && status >= 300 ? `HTTP ${status}`
      : error instanceof Error && error.message === "observation_timeout"
        ? `Connection ${command} timed out after ${timeoutMs}ms`
        : error instanceof Error ? error.message : String(error);
    const definiteRefusal = status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
    if (!test || definiteRefusal) throw new Error(diagnostic);
    const recovery = isJapaneseCli()
      ? "接続確認の結果は未確定です。同じサーバー・認証情報・接続IDで takosumi connections show <connection-id> を実行し、保存状態を確認してください。保存済みの verified は今回の確認結果を示すものではありません。"
      : "Connection verification outcome is unconfirmed. Run takosumi connections show <connection-id> with the same server, credential, and connection ID to read its saved state. A saved verified status does not confirm this attempt.";
    throw new Error(`${diagnostic}\n${recovery}`);
  }
}

export async function runConnectionsList(
  args: string[],
  io: CliIo,
): Promise<number> {
  const options = parseOptions(args);
  if (options.help) {
    io.stdout(connectionsListHelpText());
    return 0;
  }
  const workspaceId = optionalStringOption(options, "workspace");
  if (options.workspace !== undefined && !workspaceId?.trim()) {
    io.stderr(isJapaneseCli()
      ? "--workspace に Workspace ID を指定してください。"
      : "--workspace requires a non-blank Workspace ID.");
    return 2;
  }
  const timeoutMs = connectionObservationTimeout(options, io);
  if (timeoutMs === undefined) return 2;

  let responseStatus: number | undefined;
  try {
    const url = deployControlApiBase(options);
    const token = optionalStringOption(options, "token") ?? process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN;
    const target = { ...options, url, ...(token ? { token } : {}) };
    const response = await withinAppObservation(timeoutMs, (signal) => {
      const read = (path: string) => {
        signal.throwIfAborted();
        responseStatus = undefined;
        return requestDeployControlApi({
          path, options: target, signal,
          ...(workspaceId === undefined ? {} : { redirect: "error" }),
          onResponseStatus: (status) => {
            if (!signal.aborted) responseStatus = status;
          },
        });
      };
      return workspaceId === undefined ? read(CONNECTIONS_PATH) : readWorkspaceConnections(workspaceId, read);
    });
    io.stdout(formatConnectionsList(response, booleanOption(options, "json")));
    return 0;
  } catch (error) {
    if (error instanceof DeployControlApiError) {
      io.stderr(error.message);
    } else if (responseStatus !== undefined && responseStatus >= 300) {
      io.stderr(`HTTP ${responseStatus}`);
    } else if (error instanceof Error && error.message === "observation_timeout") {
      io.stderr(isJapaneseCli()
        ? `接続一覧の読み取りが ${timeoutMs} ms で時間切れになりました。同じオプションで connections list をもう一度実行してください。`
        : `Connection list timed out after ${timeoutMs}ms. Run connections list again with the same options.`);
    } else {
      io.stderr(error instanceof Error ? error.message : String(error));
    }
    return 1;
  }
}

async function readWorkspaceConnections(workspaceId: string, read: (path: string) => Promise<unknown>) {
  const connections: Record<string, unknown>[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  const query = new URLSearchParams({ workspaceId });
  while (true) {
    const page = await read(`${CONNECTIONS_PATH}?${query}`);
    if (!isRecord(page) || !Array.isArray(page.connections)) {
      throw new Error("Connection list returned an invalid Workspace page.");
    }
    for (const row of page.connections) {
      if (!isRecord(row) || row.scope !== "workspace" || row.workspaceId !== workspaceId ||
        typeof row.id !== "string" || !row.id.trim() || seenIds.has(row.id)) {
        throw new Error("Connection list returned an invalid or mismatched Workspace connection.");
      }
      seenIds.add(row.id);
      connections.push(row);
    }
    const cursor = page.nextCursor;
    if (cursor === undefined) return { connections };
    if (typeof cursor !== "string" || !cursor.trim() || seenCursors.has(cursor) || page.connections.length === 0) {
      throw new Error("Connection list returned an invalid or repeated pagination cursor.");
    }
    seenCursors.add(cursor);
    query.set("cursor", cursor);
  }
}

export async function runConnectionsCreate(
  args: string[],
  io: CliIo,
): Promise<number> {
  const options = parseOptions(args);
  if (options.help) {
    io.stdout(connectionsCreateHelpText());
    return 0;
  }
  try {
    const body = await connectionCreateBody(options);
    const response = await requestDeployControlApi({
      path: CONNECTIONS_PATH,
      method: "POST",
      body,
      options,
    });
    io.stdout(formatConnectionCreate(response, booleanOption(options, "json")));
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return error instanceof TypeError ? 2 : 1;
  }
}

export async function runConnectionsTest(args: string[], io: CliIo): Promise<number> {
  return await runConnectionCheck("test", args, io);
}

async function runConnectionCheck(command: "show" | "test", args: string[], io: CliIo): Promise<number> {
  const [connectionId] = args;
  const options = parseOptions(args);
  if (options.help) {
    io.stdout(command === "show" ? connectionsShowHelpText() : connectionsTestHelpText());
    return 0;
  }
  if (!connectionId || connectionId.startsWith("--")) {
    io.stderr("connection id is required");
    return 2;
  }
  const timeoutMs = connectionObservationTimeout(options, io);
  if (timeoutMs === undefined) return 2;
  try {
    const response = await observeConnectionRequest(command, connectionId, options, timeoutMs);
    const asJson = booleanOption(options, "json");
    io.stdout(command === "show" ? formatConnectionShow(response, connectionId, asJson) : formatConnectionTest(response, asJson));
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export async function runConnectionsRevoke(
  args: string[],
  io: CliIo,
): Promise<number> {
  const [connectionId, ...rest] = args;
  const options = parseOptions(rest);
  if (options.help) {
    io.stdout(connectionsRevokeHelpText());
    return 0;
  }
  if (!connectionId || connectionId.startsWith("--")) {
    io.stderr("connection id is required");
    return 2;
  }
  try {
    await requestDeployControlApi({
      path: `${CONNECTIONS_PATH}/${encodeURIComponent(connectionId)}/revoke`,
      method: "POST",
      body: {},
      options,
      allowEmpty: true,
    });
    io.stdout(
      booleanOption(options, "json")
        ? JSON.stringify({ revoked: true, connectionId }, null, 2)
        : `Connection ${connectionId} revoked`,
    );
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export async function connectionCreateBody(
  options: Record<string, string | boolean>,
): Promise<Record<string, unknown>> {
  const provider = optionalStringOption(options, "provider");
  if (!provider) throw new TypeError("--provider is required");
  if (provider.split("/").length < 3) {
    throw new TypeError("--provider must be a fully-qualified provider source");
  }
  const recipeId = optionalStringOption(options, "recipe");
  if (!recipeId) throw new TypeError("--recipe is required");
  const authMode = optionalStringOption(options, "authMode");
  if (!authMode) throw new TypeError("--auth-mode is required");
  const secretPartition = optionalStringOption(options, "secretPartition");
  if (!secretPartition) throw new TypeError("--secret-partition is required");
  const workspaceId = optionalStringOption(options, "workspace");
  const requestedScope = optionalStringOption(options, "scope");
  const scope = requestedScope ?? (workspaceId ? "workspace" : "operator");
  if (scope !== "workspace" && scope !== "operator") {
    throw new TypeError("--scope must be workspace or operator");
  }
  if (scope === "workspace" && !workspaceId) {
    throw new TypeError("--workspace is required for --scope workspace");
  }
  if (scope === "operator" && workspaceId) {
    throw new TypeError("--workspace cannot be combined with --scope operator");
  }
  const values = await optionalValuesFromOptions(options);
  const files = await filesFromOptions(options);
  if (Object.keys(values).length === 0 && files.length === 0) {
    throw new TypeError("--values-file or --files-file is required");
  }
  const displayName = optionalStringOption(options, "displayName");
  const expiresAt = optionalStringOption(options, "expiresAt");
  const scopeHints = await scopeHintsFromOptions(options);
  return {
    provider,
    ...(workspaceId ? { workspaceId } : {}),
    credentialRecipe: {
      id: recipeId,
      authMode,
      secretPartition,
    },
    scope,
    ...(displayName ? { displayName } : {}),
    ...(Object.keys(scopeHints).length > 0 ? { scopeHints } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    values,
    ...(files.length > 0 ? { files } : {}),
  };
}

async function optionalValuesFromOptions(
  options: Record<string, string | boolean>,
): Promise<Record<string, string>> {
  const valuesFile = optionalStringOption(options, "valuesFile");
  if (!valuesFile) return {};
  return await valuesFromOptions(options);
}

async function valuesFromOptions(
  options: Record<string, string | boolean>,
): Promise<Record<string, string>> {
  const valuesFile = optionalStringOption(options, "valuesFile");
  if (!valuesFile) {
    throw new TypeError("--values-file is required");
  }
  const parsed = parseJson(await readFile(valuesFile, "utf8"));
  if (!isRecord(parsed))
    throw new TypeError("--values-file must contain a JSON object");
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError(
        `--values-file field ${key} must be a non-empty string`,
      );
    }
    output[key] = value;
  }
  if (Object.keys(output).length === 0) {
    throw new TypeError("--values-file must contain at least one value");
  }
  return output;
}

async function filesFromOptions(
  options: Record<string, string | boolean>,
): Promise<readonly CreateConnectionFile[]> {
  const filesFile = optionalStringOption(options, "filesFile");
  if (!filesFile) return [];
  const parsed = parseJson(await readFile(filesFile, "utf8"));
  if (!Array.isArray(parsed)) {
    throw new TypeError("--files-file must contain a JSON array");
  }
  return parsed.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new TypeError(`--files-file entry ${index} must be an object`);
    }
    const path = stringValue(entry.path);
    const content = stringValue(entry.content);
    if (!path) {
      throw new TypeError(`--files-file entry ${index}.path is required`);
    }
    if (content === undefined) {
      throw new TypeError(`--files-file entry ${index}.content is required`);
    }
    const modeValue = entry.mode;
    const mode =
      modeValue === undefined
        ? undefined
        : typeof modeValue === "number" && Number.isInteger(modeValue)
          ? modeValue
          : undefined;
    if (modeValue !== undefined && mode === undefined) {
      throw new TypeError(
        `--files-file entry ${index}.mode must be an integer`,
      );
    }
    const envName = stringValue(entry.envName);
    return {
      path,
      content,
      ...(mode !== undefined ? { mode } : {}),
      ...(envName ? { envName } : {}),
    };
  });
}

async function scopeHintsFromOptions(
  options: Record<string, string | boolean>,
): Promise<Record<string, string>> {
  const scopeHintsFile = optionalStringOption(options, "scopeHintsFile");
  if (!scopeHintsFile) return {};
  const parsed = parseJson(await readFile(scopeHintsFile, "utf8"));
  if (!isRecord(parsed)) {
    throw new TypeError("--scope-hints-file must contain a JSON object");
  }
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError(
        `--scope-hints-file field ${key} must be a non-empty string`,
      );
    }
    output[key] = value;
  }
  return output;
}

function formatConnectionsList(response: unknown, asJson: boolean): string {
  if (asJson) return JSON.stringify(response, null, 2);
  const connections =
    isRecord(response) && Array.isArray(response.connections)
      ? response.connections
      : [];
  if (connections.length === 0) return "No connections found.";
  const lines = ["Connections:"];
  for (const value of connections) {
    if (!isRecord(value)) continue;
    lines.push(
      `  ${stringValue(value.id) ?? "unknown"}  ${
        stringValue(value.scope) ?? "unknown-scope"
      }  ${stringValue(value.provider) ?? "unknown-provider"}  ${
        stringValue(value.status) ?? "unknown-status"
      }`,
    );
  }
  lines.push(`${connections.length} connection(s)`);
  return lines.join("\n");
}

function formatConnectionCreate(response: unknown, asJson: boolean): string {
  if (asJson) return JSON.stringify(response, null, 2);
  if (!isRecord(response) || !isRecord(response.connection)) {
    return "Connection create response is missing connection details.";
  }
  const connection = response.connection;
  return [
    `Connection ${stringValue(connection.id) ?? "unknown"} created`,
    `  scope: ${stringValue(connection.scope) ?? "unknown"}`,
    `  provider: ${stringValue(connection.provider) ?? "unknown"}`,
    `  status: ${stringValue(connection.status) ?? "unknown"}`,
    `  env names: ${envNames(connection).join(", ") || "none"}`,
  ].join("\n");
}

function formatConnectionShow(response: unknown, connectionId: string, asJson: boolean): string {
  const saved = isRecord(response) && isRecord(response.connection) ? response.connection : undefined;
  const status = stringValue(saved?.status);
  if (saved?.id !== connectionId || !status) {
    throw new Error("Connection response did not match the requested ID or had no saved status.");
  }
  const connection = {
    id: connectionId,
    scope: stringValue(saved.scope),
    workspaceId: stringValue(saved.workspaceId),
    provider: stringValue(saved.provider),
    status,
    verifiedAt: stringValue(saved.verifiedAt),
  };
  if (asJson) return JSON.stringify({ connection }, null, 2);
  return [
    `Connection ${connection.id}`,
    `  saved status: ${connection.status}`,
    ...(connection.scope ? [`  scope: ${connection.scope}`] : []),
    ...(connection.workspaceId ? [`  workspace: ${connection.workspaceId}`] : []),
    ...(connection.provider ? [`  provider: ${connection.provider}`] : []),
    ...(connection.verifiedAt ? [`  last verified: ${connection.verifiedAt}`] : []),
  ].join("\n");
}

function formatConnectionTest(response: unknown, asJson: boolean): string {
  if (asJson) return JSON.stringify(response, null, 2);
  if (!isRecord(response))
    return "Connection test response is missing details.";
  return [
    `Connection test: ${stringValue(response.status) ?? "unknown"}`,
    ...(stringValue(response.detail)
      ? [`  detail: ${stringValue(response.detail)}`]
      : []),
  ].join("\n");
}

function envNames(connection: Record<string, unknown>): readonly string[] {
  return Array.isArray(connection.envNames)
    ? connection.envNames.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      )
    : [];
}
