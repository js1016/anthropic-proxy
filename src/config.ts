import { loadEnvFile } from "node:process";
import type { ApiKind } from "./model-preferences.js";

export interface Config {
  host: string;
  port: number;
  localApiKey: string;
  foundryBaseUrl: string;
  defaultModel: string;
  // 未设置 FOUNDRY_OPENAI_ENDPOINT 时不启用 GPT（OpenAI Responses）代理。
  openai?: { baseUrl: string; model: string; maxImages: number };
  azureTenantId: string;
  maxRequestBodyBytes: number;
}

export function loadEnvironment(): void {
  try {
    loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("无法读取 .env，请检查文件格式和访问权限。");
    }
  }
}

function readInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数。`);
  }
  return value;
}

function normalizeEndpoint(name: string, endpoint: string, api: ApiKind): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`${name} 必须是有效的 HTTPS 地址。`);
  }

  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} 必须使用 HTTPS，且不能包含凭据、查询参数或片段。`);
  }

  const path = url.pathname.replace(/\/+$/, "");
  const operation = api === "anthropic" ? "messages" : "responses";
  if (!new RegExp(`^/${api}(?:/v1(?:/${operation})?)?$`).test(path)) {
    throw new Error(`${name} 路径必须是 /${api}、/${api}/v1 或 /${api}/v1/${operation}。`);
  }
  return `${url.origin}/${api}`;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const localApiKey = env.LOCAL_API_KEY?.trim();
  if (!localApiKey || /[\r\n]/.test(localApiKey)) {
    throw new Error("请设置非空且不含换行的 LOCAL_API_KEY；可先复制 .env.example 为 .env。");
  }
  const endpoint = env.FOUNDRY_ENDPOINT?.trim();
  if (!endpoint) {
    throw new Error("请在 .env 或环境变量中设置 FOUNDRY_ENDPOINT。");
  }
  const host = env.HOST?.trim() || "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    throw new Error("HOST 仅允许 127.0.0.1、::1 或 localhost，以避免暴露 Azure 登录权限。");
  }
  const azureTenantId = env.AZURE_TENANT_ID?.trim();
  if (!azureTenantId || !/^[a-zA-Z0-9.-]+$/.test(azureTenantId)) {
    throw new Error("请设置有效的 AZURE_TENANT_ID，以便通过浏览器在指定租户中登录。");
  }
  const openaiEndpoint = env.FOUNDRY_OPENAI_ENDPOINT?.trim();

  return {
    host,
    port: readInteger(env, "PORT", 8787, 1, 65535),
    localApiKey,
    foundryBaseUrl: normalizeEndpoint("FOUNDRY_ENDPOINT", endpoint, "anthropic"),
    defaultModel: env.DEFAULT_MODEL?.trim() || "claude-opus-5-5",
    openai: openaiEndpoint ? {
      baseUrl: normalizeEndpoint("FOUNDRY_OPENAI_ENDPOINT", openaiEndpoint, "openai"),
      model: env.OPENAI_MODEL?.trim() || "gpt-6.3-astra",
      // Azure OpenAI 单次请求（含历史记录）最多接受 50 张图片。
      maxImages: readInteger(env, "OPENAI_MAX_IMAGES", 50, 1, 1500),
    } : undefined,
    azureTenantId,
    // Codex 等客户端每轮重发完整历史（含全部截图），长会话的请求体可达上百 MiB。
    maxRequestBodyBytes: readInteger(env, "MAX_REQUEST_BODY_MB", 256, 1, 512) * 1024 * 1024,
  };
}
