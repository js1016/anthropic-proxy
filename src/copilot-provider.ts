import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config.js";
import { modelPreferences } from "./model-preferences.js";

const providerName = "anthropic-proxy";
type JsonObject = Record<string, unknown>;

export type CopilotRegistration =
  | { status: "configured"; configPath: string; command: string; updated: boolean }
  | { status: "missing-directory" }
  | { status: "failed"; message: string };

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
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  const providers = upsert((existing.providers as unknown[]) ?? [], (entry) => entry.name === providerName, (entry) => {
    const provider: JsonObject = {
      ...entry,
      name: providerName,
      type: "anthropic",
      baseUrl: `http://${host}:${config.port}`,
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
  const models = upsert(
    (existing.models as unknown[]) ?? [],
    (entry) => entry.provider === providerName && entry.id === config.defaultModel,
    (entry) => {
      const baseModel = typeof entry.modelId === "string" && entry.modelId ? entry.modelId : config.defaultModel;
      const capabilities = isObject(entry.capabilities) ? entry.capabilities : undefined;
      const limits = capabilities && isObject(capabilities.limits) ? capabilities.limits : undefined;
      return {
        ...entry,
        id: config.defaultModel,
        provider: providerName,
        // CLI 使用基础型号匹配模型能力，wireModel 保留实际的 Foundry 部署名。
        modelId: baseModel === "claude-opus-5-5" ? "claude-opus-5.5" : baseModel,
        wireModel: config.defaultModel,
        maxContextWindowTokens: modelPreferences.maxContextWindowTokens,
        maxPromptTokens: modelPreferences.maxPromptTokens,
        maxOutputTokens: modelPreferences.maxOutputTokens,
        ...(limits ? {
          capabilities: {
            ...capabilities,
            limits: {
              ...limits,
              max_context_window_tokens: modelPreferences.maxContextWindowTokens,
              max_prompt_tokens: modelPreferences.maxPromptTokens,
              max_output_tokens: modelPreferences.maxOutputTokens,
            },
          },
        } : {}),
      };
    },
  );
  return { ...existing, providers, models };
}

export async function registerCopilotProvider(
  config: Config,
  options: { profileDirectory?: string } = {},
): Promise<CopilotRegistration> {
  const directory = join(options.profileDirectory ?? (process.env.USERPROFILE || homedir()), ".copilot");
  const configPath = join(directory, "providers.json");
  const modelReference = `${providerName}/${config.defaultModel}`;
  const command = `copilot --model '${modelReference.replaceAll("'", "''")}' --context ${modelPreferences.contextTier} --reasoning-effort ${modelPreferences.reasoningEffort}`;
  const success = (updated: boolean): CopilotRegistration => ({ status: "configured", configPath, command, updated });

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
