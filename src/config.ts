import { loadEnvFile } from "node:process";

export interface Config {
  host: string;
  port: number;
  localApiKey: string;
  foundryBaseUrl: string;
  defaultModel: string;
  azureTenantId: string;
  requestTimeoutMs: number;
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

function normalizeEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("FOUNDRY_ENDPOINT 必须是有效的 HTTPS 地址。");
  }

  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("FOUNDRY_ENDPOINT 必须使用 HTTPS，且不能包含凭据、查询参数或片段。");
  }

  const path = url.pathname.replace(/\/+$/, "");
  if (!/^\/anthropic(?:\/v1(?:\/messages)?)?$/.test(path)) {
    throw new Error("FOUNDRY_ENDPOINT 路径必须是 /anthropic、/anthropic/v1 或 /anthropic/v1/messages。");
  }
  return `${url.origin}/anthropic`;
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

  return {
    host,
    port: readInteger(env, "PORT", 8787, 1, 65535),
    localApiKey,
    foundryBaseUrl: normalizeEndpoint(endpoint),
    defaultModel: env.DEFAULT_MODEL?.trim() || "claude-opus-5-5",
    azureTenantId,
    requestTimeoutMs: readInteger(env, "REQUEST_TIMEOUT_MS", 600_000, 1_000, 2_147_483_647),
    maxRequestBodyBytes: readInteger(env, "MAX_REQUEST_BODY_MB", 32, 1, 256) * 1024 * 1024,
  };
}
