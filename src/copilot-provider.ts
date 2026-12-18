import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.js";
import { modelPreferences, type ApiKind } from "./model-preferences.js";

type JsonObject = Record<string, unknown>;

export type CopilotRegistration =
  | { status: "configured"; configPath: string; commands: Partial<Record<ApiKind, string>>; updated: boolean }
  | { status: "missing-directory" }
  | { status: "failed"; message: string };

interface ProxiedModel {
  api: ApiKind;
  provider: string;
  deployment: string;
  // 除 name 和 apiKey 外，由本代理决定的 provider 字段。
  settings: JsonObject;
}

function proxiedModels(config: Config): ProxiedModel[] {
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  const localUrl = `http://${host}:${config.port}`;
  return [
    { api: "anthropic", provider: "anthropic-proxy", deployment: config.defaultModel, settings: { type: "anthropic", baseUrl: localUrl } },
    ...(config.openai ? [{
      api: "openai" as const,
      provider: "openai-proxy",
      deployment: config.openai.model,
      // 本代理只实现 HTTP 上的 Responses API，不能让客户端改用 Chat Completions 或 WebSocket。
      settings: { type: "openai", wireApi: "responses", transport: "http", baseUrl: `${localUrl}/openai/v1` },
    }] : []),
  ];
}

class ProviderConfigError extends Error {}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readExisting(path: string): Promise<string | null> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new ProviderConfigError("providers.json 不是普通文件，已保留原文件，请手动配置。");
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function parseConfiguration(content: string | null): JsonObject {
  if (content === null) {
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    throw new ProviderConfigError("providers.json 不是有效的 JSON，已保留原文件，请手动修正。");
  }
  if (!isObject(value) || (value.providers !== undefined && !Array.isArray(value.providers)) ||
    (value.models !== undefined && !Array.isArray(value.models))) {
    throw new ProviderConfigError("providers.json 的 providers 和 models 必须是数组，已保留原文件。");
  }
  return value;
}

function upsert(entries: unknown[], matches: (entry: JsonObject) => boolean, update: (entry: JsonObject) => JsonObject): unknown[] {
  const indexes = entries.flatMap((entry, index) => isObject(entry) && matches(entry) ? [index] : []);
  if (indexes.length > 1) {
    throw new ProviderConfigError("providers.json 中本代理的条目重复，已保留原文件，请先合并重复条目。");
  }
  if (indexes.length === 0) {
    return [...entries, update({})];
  }
  return entries.map((entry, index) => index === indexes[0] ? update(entry as JsonObject) : entry);
}

function mergeConfiguration(existing: JsonObject, config: Config): JsonObject {
  let providers = (existing.providers as unknown[]) ?? [];
  let models = (existing.models as unknown[]) ?? [];
  for (const target of proxiedModels(config)) {
    const preferences = modelPreferences[target.api];
    providers = upsert(providers, (entry) => entry.name === target.provider, (entry) => {
      const provider: JsonObject = {
        ...entry,
        name: target.provider,
        ...target.settings,
        apiKey: config.localApiKey,
      };
      // 本代理使用当前 .env 的本地 key，不能让旧认证来源或认证头覆盖它。
      for (const key of ["apiKeyEnvVar", "apiKeyCommand", "bearerToken", "bearerTokenEnvVar", "bearerTokenCommand"]) {
        delete provider[key];
      }
      if (isObject(provider.headers)) {
        provider.headers = Object.fromEntries(Object.entries(provider.headers).filter(([name]) =>
          !["authorization", "x-api-key", "api-key"].includes(name.toLowerCase()),
        ));
      }
      return provider;
    });
    models = upsert(
      models,
      (entry) => entry.provider === target.provider && entry.id === target.deployment,
      (entry) => {
        const baseModel = typeof entry.modelId === "string" && entry.modelId ? entry.modelId : target.deployment;
        const capabilities = isObject(entry.capabilities) ? entry.capabilities : undefined;
        const limits = capabilities && isObject(capabilities.limits) ? capabilities.limits : undefined;
        return {
          ...entry,
          id: target.deployment,
          provider: target.provider,
          // CLI 使用基础型号匹配模型能力，wireModel 保留实际的 Foundry 部署名。
          modelId: baseModel === "claude-opus-5-5" ? "claude-opus-5.5" : baseModel,
          wireModel: target.deployment,
          maxContextWindowTokens: preferences.maxContextWindowTokens,
          maxPromptTokens: preferences.maxPromptTokens,
          maxOutputTokens: preferences.maxOutputTokens,
          ...(limits ? {
            capabilities: {
              ...capabilities,
              limits: {
                ...limits,
                max_context_window_tokens: preferences.maxContextWindowTokens,
                max_prompt_tokens: preferences.maxPromptTokens,
                max_output_tokens: preferences.maxOutputTokens,
              },
            },
          } : {}),
        };
      },
    );
  }
  return { ...existing, providers, models };
}

export async function registerCopilotProvider(
  config: Config,
  options: { profileDirectory?: string } = {},
): Promise<CopilotRegistration> {
  const directory = join(options.profileDirectory ?? (process.env.USERPROFILE || homedir()), ".copilot");
  const configPath = join(directory, "providers.json");
  const commands: Partial<Record<ApiKind, string>> = {};
  for (const target of proxiedModels(config)) {
    const reference = `${target.provider}/${target.deployment}`;
    const preferences = modelPreferences[target.api];
    commands[target.api] = `copilot --model '${reference.replaceAll("'", "''")}' --context ${preferences.contextTier} --reasoning-effort ${preferences.reasoningEffort}`;
  }
  const success = (updated: boolean): CopilotRegistration => ({ status: "configured", configPath, commands, updated });

  try {
    let folder;
    try {
      folder = await stat(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing-directory" };
      }
      throw error;
    }
    if (!folder.isDirectory()) {
      return { status: "missing-directory" };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await readExisting(configPath);
      const existing = parseConfiguration(before);
      const merged = mergeConfiguration(existing, config);
      if (JSON.stringify(existing) === JSON.stringify(merged)) {
        return success(false);
      }
      const content = `${JSON.stringify(merged, null, 2)}\n`;
      if (before === null) {
        try {
          await writeFile(configPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
          return success(true);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            continue;
          }
          throw error;
        }
      }

      const temporary = join(directory, `.providers-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
        // 合并期间若配置被其他程序修改，重新读取，避免用旧快照覆盖。
        if (await readExisting(configPath) !== before) {
          continue;
        }
        await rename(temporary, configPath);
        return success(true);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    }
    throw new ProviderConfigError("providers.json 在更新期间被修改，已跳过自动配置，请重启代理重试。");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      status: "failed",
      message: error instanceof ProviderConfigError
        ? error.message
        : `无法读取或写入 Copilot CLI 配置${code ? `（${code}）` : ""}，已跳过自动配置。`,
    };
  }
}
