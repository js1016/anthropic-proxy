import assert from "node:assert/strict";
import { test } from "node:test";
import { readConfig } from "../src/config.js";

const baseEnv = {
  LOCAL_API_KEY: "test-local-key",
  FOUNDRY_ENDPOINT: "https://example.services.ai.azure.com/anthropic/v1/messages",
  AZURE_TENANT_ID: "test-tenant",
};

test("统一处理 Foundry 基础地址、版本地址和完整 Messages 地址", () => {
  for (const path of ["/anthropic", "/anthropic/", "/anthropic/v1", "/anthropic/v1/messages/"]) {
    const config = readConfig({ ...baseEnv, FOUNDRY_ENDPOINT: `https://example.services.ai.azure.com${path}` });
    assert.equal(config.foundryBaseUrl, "https://example.services.ai.azure.com/anthropic");
  }
});

test("拒绝不安全或可能导致错误路由的上游地址", () => {
  for (const endpoint of [
    "not-a-url",
    "http://example.services.ai.azure.com/anthropic",
    "https://user:password@example.services.ai.azure.com/anthropic",
    "https://example.services.ai.azure.com/anthropic?key=example",
    "https://example.services.ai.azure.com/anthropic#fragment",
    "https://example.services.ai.azure.com/v1/messages",
  ]) {
    assert.throws(() => readConfig({ ...baseEnv, FOUNDRY_ENDPOINT: endpoint }), /FOUNDRY_ENDPOINT/);
  }
});

test("未设置 GPT 地址时不启用；Responses 各级地址统一为 /openai 基础地址并使用默认部署", () => {
  assert.equal(readConfig(baseEnv).openai, undefined);
  assert.equal(readConfig({ ...baseEnv, FOUNDRY_OPENAI_ENDPOINT: " ", OPENAI_MODEL: "gpt-6.3-astra" }).openai, undefined);
  for (const path of ["/openai", "/openai/v1/", "/openai/v1/responses", "/openai/v1/responses/"]) {
    const config = readConfig({ ...baseEnv, FOUNDRY_OPENAI_ENDPOINT: `https://example.services.ai.azure.com${path}` });
    assert.deepEqual(config.openai, { baseUrl: "https://example.services.ai.azure.com/openai", model: "gpt-6.3-astra", maxImages: 50 });
  }
  const custom = readConfig({ ...baseEnv, FOUNDRY_OPENAI_ENDPOINT: "https://example.services.ai.azure.com/openai/v1", OPENAI_MODEL: " my-gpt " });
  assert.equal(custom.openai?.model, "my-gpt");
  assert.equal(custom.defaultModel, "claude-opus-5-5");
});

test("拒绝不安全或可能导致错误路由的 GPT 上游地址", () => {
  for (const endpoint of [
    "not-a-url",
    "http://example.services.ai.azure.com/openai/v1/responses",
    "https://example.services.ai.azure.com/openai/v1/responses?api-version=preview",
    "https://example.services.ai.azure.com/openai/v1/chat/completions",
    "https://example.services.ai.azure.com/anthropic/v1/messages",
  ]) {
    assert.throws(() => readConfig({ ...baseEnv, FOUNDRY_OPENAI_ENDPOINT: endpoint }), /FOUNDRY_OPENAI_ENDPOINT/);
  }
});

test("拒绝缺失的本地凭据、对外监听以及无效的数值配置", () => {
  assert.throws(() => readConfig({ ...baseEnv, LOCAL_API_KEY: "" }), /LOCAL_API_KEY/);
  assert.throws(() => readConfig({ ...baseEnv, LOCAL_API_KEY: "key\ninjected" }), /LOCAL_API_KEY/);
  assert.throws(() => readConfig({ ...baseEnv, HOST: "0.0.0.0" }), /HOST/);
  for (const port of ["0", "65536", "8787abc", "8e3", "1.5"]) {
    assert.throws(() => readConfig({ ...baseEnv, PORT: port }), /PORT/);
  }
  assert.throws(() => readConfig({ ...baseEnv, MAX_REQUEST_BODY_MB: "513" }), /MAX_REQUEST_BODY_MB/);
  const gpt = { ...baseEnv, FOUNDRY_OPENAI_ENDPOINT: "https://example.services.ai.azure.com/openai" };
  for (const value of ["0", "1501", "50.5"]) {
    assert.throws(() => readConfig({ ...gpt, OPENAI_MAX_IMAGES: value }), /OPENAI_MAX_IMAGES/);
  }
});

test("默认请求体上限容纳 Codex 长会话；GPT 单次请求图片上限默认 50 且可配置", () => {
  assert.equal(readConfig(baseEnv).maxRequestBodyBytes, 256 * 1024 * 1024);
  assert.equal(readConfig({ ...baseEnv, MAX_REQUEST_BODY_MB: "512" }).maxRequestBodyBytes, 512 * 1024 * 1024);
  const gpt = { ...baseEnv, FOUNDRY_OPENAI_ENDPOINT: "https://example.services.ai.azure.com/openai" };
  assert.equal(readConfig(gpt).openai?.maxImages, 50);
  assert.equal(readConfig({ ...gpt, OPENAI_MAX_IMAGES: "20" }).openai?.maxImages, 20);
});

test("浏览器登录必须指定租户，且租户不能改变认证服务器地址", () => {
  for (const tenant of ["", "../common", "tenant/path", "tenant?query", "tenant@other.invalid"]) {
    assert.throws(() => readConfig({ ...baseEnv, AZURE_TENANT_ID: tenant }), /AZURE_TENANT_ID/);
  }
});
