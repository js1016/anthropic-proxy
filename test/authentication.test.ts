import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicClientApplication } from "@azure/msal-node";
import { createAuthenticatedTokenProvider } from "../src/authentication.js";
import { readConfig } from "../src/config.js";
import { AzureAuthenticationError } from "../src/token-provider.js";

const config = readConfig({
  LOCAL_API_KEY: "test-local-key",
  FOUNDRY_ENDPOINT: "https://example.services.ai.azure.com/anthropic",
  AZURE_TENANT_ID: "test-tenant",
});
const account = {
  homeAccountId: "test-account",
  environment: "login.microsoftonline.com",
  tenantId: "test-tenant",
  username: "test-user",
  localAccountId: "test-account",
};

function result(token: string) {
  return { accessToken: token, expiresOn: new Date(Date.now() + 3_600_000), account };
}

test("启动浏览器登录后返回令牌，续期强制使用相同账户和固定资源，不复用缓存 access token", async (t) => {
  const calls: string[] = [];
  const logs: string[] = [];
  const provider = await createAuthenticatedTokenProvider(config, {
    createClient: (configuration) => {
      assert.equal(configuration.auth.clientId, "04b07795-8ddb-461a-bbee-02f9e1bf7b46");
      assert.equal(configuration.auth.authority, "https://login.microsoftonline.com/test-tenant");
      return {
        acquireTokenInteractive: async (request) => {
          assert.deepEqual(request.scopes, ["https://ai.azure.com/.default"]);
          calls.push("interactive");
          await request.openBrowser("https://login.microsoftonline.com/test");
          return result("fake-initial-token");
        },
        acquireTokenSilent: async (request) => {
          assert.equal(request.account, account);
          assert.deepEqual(request.scopes, ["https://ai.azure.com/.default"]);
          assert.equal(request.forceRefresh, true);
          calls.push("refresh");
          return result("fake-renewed-token");
        },
      };
    },
    openBrowser: async () => { calls.push("browser"); },
    log: (message) => { logs.push(message); },
  });
  t.after(() => provider.dispose());

  assert.equal(await provider.getToken(), "fake-initial-token");
  assert.deepEqual(calls, ["interactive", "browser"]);
  provider.invalidate("fake-initial-token");
  assert.equal(await provider.getToken(), "fake-renewed-token");
  assert.deepEqual(calls, ["interactive", "browser", "refresh"]);
  assert.ok(logs.some((message) => /access token 到期：.*剩余/.test(message)));
  assert.ok(logs.some((message) => /Refresh token.*精确到期时间未知/.test(message)));
  assert.ok(logs.every((message) => !message.includes("fake-initial-token") && !message.includes("fake-renewed-token")));
});

test("浏览器登录失败只保留安全错误代码，不泄露原始诊断", async () => {
  await assert.rejects(createAuthenticatedTokenProvider(config, {
    createClient: () => ({
      acquireTokenInteractive: async () => { throw new Error("AADSTS65001 private-account private-token"); },
      acquireTokenSilent: async () => { throw new Error("不应刷新"); },
    }),
    log: () => {},
  }), (error: unknown) => {
    assert.ok(error instanceof AzureAuthenticationError);
    assert.match(error.message, /AADSTS65001/);
    assert.equal(error.requiresLogin, true);
    assert.doesNotMatch(error.message, /az login|private-account|private-token/);
    return true;
  });
});

test("认证 HTTP 请求正常执行但不输出 HTTP 明细或 token 正文", async (t) => {
  const logs: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    return Response.json({ access_token: "private-token-response" });
  });
  const provider = await createAuthenticatedTokenProvider(config, {
    createClient: (configuration) => ({
      acquireTokenInteractive: async () => {
        const network = configuration.system!.networkClient!;
        await network.sendPostRequestAsync("https://login.microsoftonline.com/test-tenant/oauth2/v2.0/token", {
          body: "refresh_token=private-token-request",
        });
        return result("fake-token");
      },
      acquireTokenSilent: async () => result("fake-renewed-token"),
    }),
    log: (message) => { logs.push(message); },
  });
  t.after(() => provider.dispose());
  assert.ok(logs.every((message) => !message.includes("[认证 HTTP]")));
  assert.ok(logs.every((message) => !/private-token-request|private-token-response/.test(message)));
});

test("刷新要求 MFA 时不会再次打开浏览器，也不尝试其他认证方式", async (t) => {
  let interactions = 0;
  let acquisitions = 0;
  const provider = await createAuthenticatedTokenProvider(config, {
    createClient: () => ({
      acquireTokenInteractive: async () => {
        interactions++;
        return result("fake-initial-token");
      },
      acquireTokenSilent: async () => {
        acquisitions++;
        throw new Error("AADSTS50076 private-account");
      },
    }),
    log: () => {},
  });
  t.after(() => provider.dispose());
  provider.invalidate("fake-initial-token");
  await assert.rejects(provider.getToken(), (error: unknown) => {
    assert.ok(error instanceof AzureAuthenticationError);
    assert.match(error.message, /浏览器登录/);
    assert.match(error.message, /AADSTS50076/);
    assert.doesNotMatch(error.message, /az login|private-account/);
    return true;
  });
  assert.equal(interactions, 1);
  assert.equal(acquisitions, 1);
});

test("真实 MSAL 流程通过本机回调取得 refresh token，并在 access token 仍有效时使用轮换后的 refresh token", { timeout: 10_000 }, async (t) => {
  const tenant = "00000000-0000-0000-0000-000000000001";
  const authority = `https://login.microsoftonline.com/${tenant}`;
  const tokenUrl = `${authority}/oauth2/v2.0/token`;
  const originalFetch = globalThis.fetch;
  const refreshedWith: string[] = [];
  let authorizationUrl!: URL;
  let callbackResponse!: Promise<Response>;
  let sdkFailure: unknown;
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(input));
    if (`${target.origin}${target.pathname}` !== tokenUrl) {
      assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(target.hostname), "不得访问未模拟的外部地址");
      return originalFetch(input, init);
    }
    const form = new URLSearchParams(init?.body as string);
    const isRefresh = form.get("grant_type") === "refresh_token";
    if (isRefresh) {
      refreshedWith.push(form.get("refresh_token")!);
    } else {
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.ok(form.get("code_verifier"));
    }
    const tokenNumber = refreshedWith.length;
    const idToken = `${encode({ alg: "none" })}.${encode({
      aud: "04b07795-8ddb-461a-bbee-02f9e1bf7b46",
      iss: `${authority}/v2.0`,
      tid: tenant,
      oid: "00000000-0000-0000-0000-000000000002",
      sub: "fake-subject",
      preferred_username: "test@example.invalid",
      ...(authorizationUrl.searchParams.has("nonce") ? { nonce: authorizationUrl.searchParams.get("nonce") } : {}),
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.fake-signature`;
    return Response.json({
      token_type: "Bearer",
      scope: "https://ai.azure.com/.default",
      expires_in: 3600,
      access_token: `fake-access-${tokenNumber}`,
      refresh_token: `fake-refresh-${tokenNumber}`,
      id_token: idToken,
      client_info: encode({ uid: "fake-account", utid: tenant }),
    });
  });
  const provider = await createAuthenticatedTokenProvider({ ...config, azureTenantId: tenant }, {
    createClient: (configuration) => {
      configuration.auth.cloudDiscoveryMetadata = JSON.stringify({
        tenant_discovery_endpoint: `${authority}/v2.0/.well-known/openid-configuration`,
        metadata: [{
          preferred_network: "login.microsoftonline.com",
          preferred_cache: "login.windows.net",
          aliases: ["login.microsoftonline.com", "login.windows.net"],
        }],
      });
      configuration.auth.authorityMetadata = JSON.stringify({
        authorization_endpoint: `${authority}/oauth2/v2.0/authorize`,
        token_endpoint: tokenUrl,
        end_session_endpoint: `${authority}/oauth2/v2.0/logout`,
        issuer: `${authority}/v2.0`,
        jwks_uri: `${authority}/discovery/v2.0/keys`,
      });
      const client = new PublicClientApplication(configuration);
      return {
        acquireTokenInteractive: (request) => client.acquireTokenInteractive(request).catch((error: unknown) => {
          sdkFailure = error;
          throw error;
        }),
        acquireTokenSilent: (request) => client.acquireTokenSilent(request).catch((error: unknown) => {
          sdkFailure = error;
          throw error;
        }),
      };
    },
    openBrowser: async (url) => {
      authorizationUrl = new URL(url);
      assert.ok(authorizationUrl.searchParams.get("scope")?.split(" ").includes("offline_access"));
      assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
      const callback = new URL(authorizationUrl.searchParams.get("redirect_uri")!);
      const callbackBody = new URLSearchParams({ code: "fake-authorization-code" });
      const state = authorizationUrl.searchParams.get("state");
      if (state) {
        callbackBody.set("state", state);
      }
      callbackResponse = originalFetch(callback, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: callbackBody,
      });
    },
    log: () => {},
  }).catch((error: unknown) => { throw sdkFailure ?? error; });
  t.after(() => provider.dispose());
  await callbackResponse;
  assert.equal(await provider.getToken(), "fake-access-0");
  provider.invalidate("fake-access-0");
  assert.equal(await provider.getToken(), "fake-access-1");
  provider.invalidate("fake-access-1");
  assert.equal(await provider.getToken(), "fake-access-2");
  assert.deepEqual(refreshedWith, ["fake-refresh-0", "fake-refresh-1"]);
});
