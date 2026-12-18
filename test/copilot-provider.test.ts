import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readConfig } from "../src/config.js";
import { registerCopilotProvider } from "../src/copilot-provider.js";

const config = readConfig({
  LOCAL_API_KEY: "test-local-secret",
  FOUNDRY_ENDPOINT: "https://example.services.ai.azure.com/anthropic",
  AZURE_TENANT_ID: "test-tenant",
  PORT: "8989",
});

async function profile(t: TestContext, withCopilot = true) {
  const directory = await mkdtemp(join(tmpdir(), "anthropic-proxy-profile-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const copilot = join(directory, ".copilot");
  if (withCopilot) {
    await mkdir(copilot);
  }
  return { directory, copilot, path: join(copilot, "providers.json") };
}

test("未发现用户的 .copilot 目录时跳过，不自动创建目录", async (t) => {
  const target = await profile(t, false);
  const result = await registerCopilotProvider(config, { profileDirectory: target.directory });
  assert.equal(result.status, "missing-directory");
  await assert.rejects(access(target.copilot), { code: "ENOENT" });
});

test("新建 providers.json 并同步本地地址、密钥和模型，返回命令不包含密钥", async (t) => {
  const target = await profile(t);
  const result = await registerCopilotProvider(config, { profileDirectory: target.directory });
  assert.equal(result.status, "configured");
  if (result.status !== "configured") {
    return;
  }
  assert.equal(result.configPath, target.path);
  assert.deepEqual(result.commands, {
    anthropic: "copilot --model 'anthropic-proxy/claude-opus-5-5' --context long_context --reasoning-effort max",
  });
  assert.equal(result.updated, true);
  assert.doesNotMatch(JSON.stringify(result), /test-local-secret/);
  assert.deepEqual(JSON.parse(await readFile(target.path, "utf8")), {
    providers: [{
      name: "anthropic-proxy",
      type: "anthropic",
      baseUrl: "http://127.0.0.1:8989",
      apiKey: "test-local-secret",
    }],
    models: [{
      id: "claude-opus-5-5",
      provider: "anthropic-proxy",
      modelId: "claude-opus-5.5",
      wireModel: "claude-opus-5-5",
      maxContextWindowTokens: 1_000_000,
      maxPromptTokens: 1_000_000,
      maxOutputTokens: 64_000,
    }],
  });
});

test("合并时升级本模型的长上下文和基础型号，保留其他 provider、模型及能力", async (t) => {
  const target = await profile(t);
  const otherProvider = { name: "other", type: "openai", apiKey: "other-secret", baseUrl: "https://example.invalid" };
  const otherModel = { id: "other-model", provider: "other", custom: true };
  const previousModel = {
    id: "my-deployment",
    provider: "anthropic-proxy",
    modelId: "claude-opus-5-5",
    wireModel: "old-deployment",
    supportedReasoningEfforts: ["low", "max"],
    maxContextWindowTokens: 128_000,
    maxPromptTokens: 128_000,
    maxOutputTokens: 4096,
    capabilities: {
      supports: { vision: true },
      limits: { max_context_window_tokens: 128_000, max_prompt_tokens: 128_000, max_output_tokens: 4096 },
    },
  };
  await writeFile(target.path, JSON.stringify({
    customSetting: { keep: true },
    providers: [
      otherProvider,
      {
        name: "anthropic-proxy",
        type: "anthropic",
        baseUrl: "http://localhost:1111",
        apiKey: "old-local-key",
        bearerToken: "old-bearer",
        apiKeyCommand: "old-command",
        headers: { Authorization: "old-auth", "x-api-key": "old-header-key", "anthropic-beta": "test-beta" },
      },
    ],
    models: [otherModel, previousModel, { id: "another-deployment", provider: "anthropic-proxy" }],
  }));
  const result = await registerCopilotProvider({ ...config, defaultModel: "my-deployment" }, {
    profileDirectory: target.directory,
  });
  assert.equal(result.status, "configured");
  const saved = JSON.parse(await readFile(target.path, "utf8"));
  assert.deepEqual(saved.providers[0], otherProvider);
  assert.deepEqual(saved.models[0], otherModel);
  assert.deepEqual(saved.customSetting, { keep: true });
  assert.equal(saved.providers[1].apiKey, config.localApiKey);
  assert.equal(saved.providers[1].baseUrl, "http://127.0.0.1:8989");
  assert.equal(saved.providers[1].bearerToken, undefined);
  assert.equal(saved.providers[1].apiKeyCommand, undefined);
  assert.deepEqual(saved.providers[1].headers, { "anthropic-beta": "test-beta" });
  assert.deepEqual(saved.models[1], {
    ...previousModel,
    modelId: "claude-opus-5.5",
    wireModel: "my-deployment",
    maxContextWindowTokens: 1_000_000,
    maxPromptTokens: 1_000_000,
    maxOutputTokens: 64_000,
    capabilities: {
      supports: { vision: true },
      limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 1_000_000, max_output_tokens: 64_000 },
    },
  });
  assert.deepEqual(saved.models[2], { id: "another-deployment", provider: "anthropic-proxy" });
  assert.deepEqual(await readdir(target.copilot), ["providers.json"]);
});

test("多次启动不重复注册，配置未变化时保留文件原有格式", async (t) => {
  const target = await profile(t);
  await registerCopilotProvider(config, { profileDirectory: target.directory });
  const reformatted = `${JSON.stringify(JSON.parse(await readFile(target.path, "utf8")), null, 4)}\n`;
  await writeFile(target.path, reformatted);
  const result = await registerCopilotProvider(config, { profileDirectory: target.directory });
  assert.equal(result.status, "configured");
  if (result.status === "configured") {
    assert.equal(result.updated, false);
  }
  assert.equal(await readFile(target.path, "utf8"), reformatted);
});

test("已有 900k 输入预算升级到完整 1000k，并保留会话 effort 能力配置", async (t) => {
  const target = await profile(t);
  await registerCopilotProvider(config, { profileDirectory: target.directory });
  const saved = JSON.parse(await readFile(target.path, "utf8"));
  saved.models[0].maxPromptTokens = 900_000;
  saved.models[0].supportedReasoningEfforts = ["max"];
  saved.models[0].capabilities = {
    supports: { reasoningEffort: true, vision: true },
    limits: { max_context_window_tokens: 1_000_000, max_prompt_tokens: 900_000, max_output_tokens: 64_000 },
  };
  await writeFile(target.path, JSON.stringify(saved));
  const result = await registerCopilotProvider(config, { profileDirectory: target.directory });
  assert.equal(result.status, "configured");
  if (result.status === "configured") {
    assert.equal(result.updated, true);
  }
  const upgraded = JSON.parse(await readFile(target.path, "utf8")).models[0];
  assert.equal(upgraded.maxContextWindowTokens, 1_000_000);
  assert.equal(upgraded.maxPromptTokens, 1_000_000);
  assert.equal(upgraded.maxOutputTokens, 64_000);
  assert.equal(upgraded.capabilities.limits.max_prompt_tokens, 1_000_000);
  assert.deepEqual(upgraded.capabilities.supports, { reasoningEffort: true, vision: true });
  assert.deepEqual(upgraded.supportedReasoningEfforts, ["max"]);
});

test("无效 JSON 和错误结构保持原样，错误信息不泄露已有密钥", async (t) => {
  const target = await profile(t);
  for (const original of [
    '{"apiKey":"private-existing-key",',
    "null",
    "[]",
    '{"providers":{}}',
    '{"models":"invalid"}',
  ]) {
    await writeFile(target.path, original);
    const result = await registerCopilotProvider(config, { profileDirectory: target.directory });
    assert.equal(result.status, "failed");
    assert.doesNotMatch(JSON.stringify(result), /private-existing-key|test-local-secret/);
    assert.equal(await readFile(target.path, "utf8"), original);
  }
});

test("本代理条目重复时不擅自选择或覆盖配置", async (t) => {
  const target = await profile(t);
  const original = JSON.stringify({ providers: [{ name: "anthropic-proxy" }, { name: "anthropic-proxy" }] });
  await writeFile(target.path, original);
  const result = await registerCopilotProvider(config, { profileDirectory: target.directory });
  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.match(result.message, /重复/);
  }
  assert.equal(await readFile(target.path, "utf8"), original);
});

test("providers.json 不是普通文件时不覆盖，代理仍可处理跳过结果", async (t) => {
  const target = await profile(t);
  await mkdir(target.path);
  const result = await registerCopilotProvider(config, { profileDirectory: target.directory });
  assert.equal(result.status, "failed");
  assert.deepEqual(await readdir(target.path), []);
});

test("支持 IPv6 地址，启动命令正确引用包含特殊字符的模型名", async (t) => {
  const target = await profile(t);
  const result = await registerCopilotProvider({ ...config, host: "::1", defaultModel: "model's $name" }, {
    profileDirectory: target.directory,
  });
  assert.equal(result.status, "configured");
  if (result.status === "configured") {
    assert.equal(result.commands.anthropic, "copilot --model 'anthropic-proxy/model''s $name' --context long_context --reasoning-effort max");
  }
  const saved = JSON.parse(await readFile(target.path, "utf8"));
  assert.equal(saved.providers[0].baseUrl, "http://[::1]:8989");
  assert.equal(saved.models[0].wireModel, "model's $name");
});

const openaiConfig = readConfig({
  LOCAL_API_KEY: "test-local-secret",
  FOUNDRY_ENDPOINT: "https://example.services.ai.azure.com/anthropic",
  FOUNDRY_OPENAI_ENDPOINT: "https://example.services.ai.azure.com/openai/v1/responses",
  AZURE_TENANT_ID: "test-tenant",
  PORT: "8989",
});

test("启用 GPT 时同时注册 Responses provider 和模型，两个模型各有启动命令且再次启动不重复写入", async (t) => {
  const target = await profile(t);
  const result = await registerCopilotProvider(openaiConfig, { profileDirectory: target.directory });
  assert.equal(result.status, "configured");
  if (result.status !== "configured") {
    return;
  }
  assert.deepEqual(result.commands, {
    anthropic: "copilot --model 'anthropic-proxy/claude-opus-5-5' --context long_context --reasoning-effort max",
    openai: "copilot --model 'openai-proxy/gpt-6.3-astra' --context long_context --reasoning-effort max",
  });
  assert.doesNotMatch(JSON.stringify(result), /test-local-secret/);
  const saved = JSON.parse(await readFile(target.path, "utf8"));
  assert.deepEqual(saved.providers.map((provider: { name: string }) => provider.name), ["anthropic-proxy", "openai-proxy"]);
  assert.deepEqual(saved.providers[1], {
    name: "openai-proxy",
    type: "openai",
    wireApi: "responses",
    transport: "http",
    baseUrl: "http://127.0.0.1:8989/openai/v1",
    apiKey: "test-local-secret",
  });
  assert.deepEqual(saved.models[1], {
    id: "gpt-6.3-astra",
    provider: "openai-proxy",
    modelId: "gpt-6.3-astra",
    wireModel: "gpt-6.3-astra",
    maxContextWindowTokens: 1_050_000,
    maxPromptTokens: 922_000,
    maxOutputTokens: 128_000,
  });
  const again = await registerCopilotProvider(openaiConfig, { profileDirectory: target.directory });
  assert.equal(again.status === "configured" && again.updated, false);
});

test("已有 GPT provider 被改成其他协议、WebSocket 或其他认证时恢复为本代理设置，保留自定义头和模型能力", async (t) => {
  const target = await profile(t);
  await writeFile(target.path, JSON.stringify({
    providers: [{
      name: "openai-proxy",
      type: "azure",
      wireApi: "completions",
      transport: "websockets",
      baseUrl: "http://localhost:1111/v1",
      bearerToken: "old-bearer",
      headers: { Authorization: "old-auth", "x-custom": "keep" },
    }],
    models: [{
      id: "gpt-6.3-astra",
      provider: "openai-proxy",
      maxPromptTokens: 272_000,
      capabilities: { supports: { vision: true }, limits: { max_prompt_tokens: 272_000 } },
    }],
  }));
  const result = await registerCopilotProvider(openaiConfig, { profileDirectory: target.directory });
  assert.equal(result.status, "configured");
  const saved = JSON.parse(await readFile(target.path, "utf8"));
  assert.deepEqual(saved.providers[0], {
    name: "openai-proxy",
    type: "openai",
    wireApi: "responses",
    transport: "http",
    baseUrl: "http://127.0.0.1:8989/openai/v1",
    headers: { "x-custom": "keep" },
    apiKey: "test-local-secret",
  });
  assert.equal(saved.providers[1].name, "anthropic-proxy");
  assert.equal(saved.models[0].maxPromptTokens, 922_000);
  assert.deepEqual(saved.models[0].capabilities, {
    supports: { vision: true },
    limits: { max_prompt_tokens: 922_000, max_context_window_tokens: 1_050_000, max_output_tokens: 128_000 },
  });
});
