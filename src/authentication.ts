import {
  PublicClientApplication,
  type AuthenticationResult,
  type Configuration,
  type INetworkModule,
  type InteractiveRequest,
  type NetworkRequestOptions,
  type NetworkResponse,
  type SilentFlowRequest,
} from "@azure/msal-node";
import open from "open";
import type { Config } from "./config.js";
import { AzureAuthenticationError, CachedTokenProvider, type AccessToken, type TokenProviderOptions } from "./token-provider.js";

const clientId = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";
const scope = "https://ai.azure.com/.default";
type TokenResult = Pick<AuthenticationResult, "accessToken" | "expiresOn" | "account">;

interface BrowserClient {
  acquireTokenInteractive(request: InteractiveRequest): Promise<TokenResult>;
  acquireTokenSilent(request: SilentFlowRequest): Promise<TokenResult>;
}

interface Dependencies {
  createClient?: (configuration: Configuration) => BrowserClient;
  openBrowser?: (url: string) => Promise<void>;
  log?: (message: string) => void;
  tokenOptions?: Omit<TokenProviderOptions, "log" | "onDispose">;
}

function createNetworkClient(signal: AbortSignal): INetworkModule {
  async function send<T>(url: string, method: "GET" | "POST", options?: NetworkRequestOptions, timeoutMs = 30_000): Promise<NetworkResponse<T>> {
    const response = await fetch(url, {
      method,
      headers: options?.headers,
      body: method === "POST" ? options?.body : undefined,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, 30_000)))]),
    });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.json() as T };
  }

  return {
    sendGetRequestAsync: <T>(url: string, options?: NetworkRequestOptions, timeout?: number) => send<T>(url, "GET", options, timeout),
    sendPostRequestAsync: <T>(url: string, options?: NetworkRequestOptions) => send<T>(url, "POST", options),
  };
}

function toAccessToken(result: TokenResult): AccessToken {
  return { token: result.accessToken, expiresOnTimestamp: result.expiresOn?.getTime() ?? 0 };
}

export async function createAuthenticatedTokenProvider(
  config: Config,
  dependencies: Dependencies = {},
): Promise<CachedTokenProvider> {
  const log = dependencies.log ?? console.log;
  const controller = new AbortController();
  try {
    const client = (dependencies.createClient ?? ((configuration) => new PublicClientApplication(configuration)))({
      auth: {
        clientId,
        authority: `https://login.microsoftonline.com/${config.azureTenantId}`,
      },
      system: {
        loggerOptions: { piiLoggingEnabled: false, loggerCallback: () => { } },
        disableInternalRetries: true,
        networkClient: createNetworkClient(controller.signal),
      },
    });
    log("[认证] 正在打开浏览器登录 Microsoft Entra ID 以获取访问令牌。");
    const initial = await client.acquireTokenInteractive({
      scopes: [scope],
      openBrowser: dependencies.openBrowser ?? (async (url) => { await open(url, { wait: false }); }),
      successTemplate: "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>登录成功</title><p>登录成功，可以关闭此页面并返回控制台。</p></html>",
      errorTemplate: "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>登录失败</title><p>登录失败，请返回控制台查看安全诊断。</p></html>",
    });
    const account = initial.account;
    if (!account) {
      throw new AzureAuthenticationError("浏览器登录没有返回可用于刷新令牌的账户，请重新启动代理登录。", true);
    }

    return new CachedTokenProvider({
      getToken: async () => {
        // 强制使用 refresh token 发起网络请求，不能复用 MSAL 中尚未到期的 access token。
        const result = await client.acquireTokenSilent({ account, scopes: [scope], forceRefresh: true });
        return toAccessToken(result);
      },
    }, toAccessToken(initial), {
      ...dependencies.tokenOptions,
      log,
      onDispose: () => controller.abort(),
    });
  } catch (error) {
    controller.abort();
    throw AzureAuthenticationError.from(error);
  }
}
