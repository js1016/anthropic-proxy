import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConsoleOutput } from "../src/console-output.js";
import { createTestOutput, MemoryStream } from "./console-fixture.js";

test("请求状态在同一动态区域变化，每 100ms 更新等待秒数，最终仅保留一条汇总", () => {
  let now = new Date(2026, 10, 10, 14, 3, 2).getTime();
  const ui = createTestOutput({ now: () => now });
  const progress = ui.output.startRequest(829, true);
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:02 - | 收到本地客户端请求：0.81k | 待解析 effort，已用：0.0s，准备转发至 Foundry。");
  progress.received("max");
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:02 - | 收到本地客户端请求：0.81k | max effort，已用：0.0s，准备转发至 Foundry。");
  progress.forwarded();
  assert.equal(ui.interval, 100);
  now += 100;
  ui.tick();
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:02 - / 已转发请求：0.81k | max effort，已用：0.1s，等待 Foundry 响应。");
  now += 2900;
  progress.responseReceived();
  progress.addResponseBytes(1382);
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:05 - | Foundry服务器响应：1.35k | 3.0s，流式转发至客户端。");
  now += 300;
  progress.finish(200, false);
  assert.equal(ui.stream.text, "2026-11-10 14:03:05 - 成功完成消息代理，请求：0.81k | max effort，响应：1.35k | 3.3s\n");
  assert.equal(ui.refreshing, false);
  assert.ok(ui.clears > 0);
});

test("响应阶段的动画、累计字节和总耗时每 100ms 更新，不再显示请求信息", () => {
  let now = new Date(2026, 10, 11, 10, 25, 57).getTime();
  const ui = createTestOutput({ now: () => now });
  const progress = ui.output.startRequest(2048);
  progress.received("max");
  progress.forwarded();
  now += 1000;
  progress.responseReceived();
  progress.addResponseBytes(1024);
  assert.equal(ui.frames.at(-1), "2026-11-11 10:25:58 - | Foundry服务器响应：1.00k | 1.0s，流式转发至客户端。");
  now += 100;
  ui.tick();
  assert.match(ui.frames.at(-1)!, /\/ Foundry服务器响应：1\.00k \| 1\.1s/);
  progress.addResponseBytes(2048);
  now += 100;
  ui.tick();
  assert.match(ui.frames.at(-1)!, /- Foundry服务器响应：3\.00k \| 1\.2s/);
  now += 100;
  ui.tick();
  assert.ok(ui.frames.at(-1)!.includes("\\ Foundry服务器响应：3.00k | 1.3s"));
  now += 100;
  ui.tick();
  assert.ok(ui.frames.at(-1)!.includes("| Foundry服务器响应：3.00k | 1.4s"));
  const responseFrames = ui.frames.filter((frame) => frame.includes("Foundry服务器响应"));
  assert.ok(responseFrames.every((frame) => !frame.includes("effort") && !frame.includes("请求")));
  progress.finish(200, false);
  assert.equal(ui.refreshing, false);
  assert.equal(ui.stream.text.trim().split("\n").length, 1);
  assert.doesNotMatch(ui.stream.text, / - [|/\\-] /);
});

test("并发请求分别保留动态状态，插入认证日志不会丢失其他请求", () => {
  let now = new Date(2026, 10, 10, 14, 3, 2).getTime();
  const errors = new MemoryStream(false);
  const ui = createTestOutput({ now: () => now, errorStream: errors });
  const first = ui.output.startRequest(1024);
  first.received("medium");
  first.forwarded();
  const second = ui.output.startRequest(2048);
  second.received("max");
  second.forwarded();
  now += 200;
  ui.tick();
  assert.equal(ui.frames.at(-1)?.split("\n").length, 2);
  second.finish(200, false);
  assert.match(ui.frames.at(-1)!, /已转发请求：1.00k \| medium effort/);
  assert.doesNotMatch(ui.frames.at(-1)!, /max effort/);
  assert.doesNotMatch(ui.frames.at(-1)!, /2.00k/);
  ui.output.log("[认证] 令牌续期成功。");
  ui.output.error("服务错误诊断");
  assert.match(ui.frames.at(-1)!, /已用：0.2s，等待 Foundry 响应/);
  assert.equal(errors.text, "2026-11-10 14:03:02 - 服务错误诊断\n");
  assert.doesNotMatch(ui.stream.text, /服务错误诊断/);
  first.finish(200, false);
  assert.equal(ui.stream.text.match(/成功完成消息代理/g)?.length, 2);
  assert.equal(ui.stream.text.match(/\| max effort/g)?.length, 1);
  assert.equal(ui.stream.text.match(/\| medium effort/g)?.length, 1);
  assert.equal(ui.stream.text.match(/\[认证\]/g)?.length, 1);
  assert.equal(ui.refreshing, false);
});

test("重定向输出只写最终一行，不包含进度帧、光标控制码或重复汇总", () => {
  const ui = createTestOutput({ tty: false });
  const progress = ui.output.startRequest(1024, true);
  progress.received();
  progress.forwarded();
  progress.responseReceived();
  progress.addResponseBytes(2048);
  assert.equal(ui.stream.text, "");
  progress.finish(200, false);
  progress.finish(200, false);
  assert.equal(ui.frames.length, 0);
  assert.equal(ui.refreshing, false);
  assert.equal(ui.stream.text.trim().split("\n").length, 1);
  assert.match(ui.stream.text, /请求：1.00k \| 未指定 effort，响应：2.00k \|/);
  assert.doesNotMatch(ui.stream.text, /\u001b/);
});

test("错误和中断统一显示请求、响应、耗时、状态和原因，完成后停止刷新", () => {
  let now = new Date(2026, 10, 11, 10, 10, 23).getTime();
  const ui = createTestOutput({ now: () => now });
  const failed = ui.output.startRequest(1024);
  failed.received("max");
  failed.forwarded();
  failed.addResponseBytes(512);
  failed.fail("上游 HTTP 429：limited");
  now += 2500;
  failed.finish(429, false);
  const aborted = ui.output.startRequest(0, true);
  aborted.forwarded();
  aborted.fail("客户端已断开连接");
  now += 500;
  aborted.finish(undefined, true);
  assert.equal(ui.stream.text,
    "2026-11-11 10:10:25 - 消息代理失败（HTTP 429），请求：1.00k | max effort，响应：0.50k | 2.5s，原因：上游 HTTP 429：limited\n" +
    "2026-11-11 10:10:26 - 消息代理已中断，请求：0.00k | 未解析 effort，响应：0.00k | 0.5s，原因：客户端已断开连接\n");
  assert.doesNotMatch(ui.stream.text, /成功完成/);
  assert.equal(ui.refreshing, false);
});

test("显式 null 与异常 effort 安全显示，不把任意字段正文写入控制台", () => {
  for (const [value, expected] of [
    [null, "null"],
    [{ token: "private-value" }, "无效值"],
    ["max\nprivate-value\u001b[31m", "无效值"],
  ] as const) {
    const ui = createTestOutput();
    const progress = ui.output.startRequest(0, true);
    progress.received(value);
    progress.forwarded();
    progress.finish(400, false);
    assert.ok(ui.stream.text.includes(`| ${expected} effort`));
    assert.doesNotMatch(ui.stream.text, /private-value|\u001b/);
  }
});

test("前三阶段使用统一亮蓝色，成功用绿色，失败及中断用红色并显示原因", () => {
  const ui = createTestOutput({ colors: true });
  const successful = ui.output.startRequest();
  successful.received("max");
  successful.forwarded();
  successful.responseReceived();
  assert.ok(ui.frames.every((frame) => frame.startsWith("\u001b[94m") && !frame.includes("\u001b[35m")));
  successful.finish(200, false);
  assert.match(ui.stream.text, /\u001b\[32m.*成功完成消息代理/);
  const failed = ui.output.startRequest();
  failed.fail("连接超时：UND_ERR_CONNECT_TIMEOUT");
  failed.finish(502, false);
  const interrupted = ui.output.startRequest();
  interrupted.fail("上游连续 10 分钟未返回新字节");
  interrupted.finish(200, true);
  assert.match(ui.stream.text, /\u001b\[31m.*消息代理失败/);
  assert.match(ui.stream.text, /\u001b\[31m.*消息代理已中断/);
  assert.match(ui.stream.text, /原因：连接超时：UND_ERR_CONNECT_TIMEOUT/);
  assert.doesNotMatch(ui.stream.text, /\u001b\[33m/);
});

test("真实终端渲染器使用覆盖控制序列，最终汇总清理动态区域", () => {
  const stream = new MemoryStream(true);
  const output = new ConsoleOutput({ stream });
  const progress = output.startRequest(1024);
  progress.forwarded();
  progress.responseReceived();
  progress.addResponseBytes(2048);
  progress.finish(200, false);
  output.dispose();
  assert.match(stream.text, /\u001b\[/);
  assert.match(stream.text, /成功完成消息代理/);
  assert.equal(stream.text.match(/成功完成消息代理/g)?.length, 1);
});

test("启动信息集中在分隔区内，颜色只用于终端，不泄露本地密钥", () => {
  const stream = new MemoryStream(true);
  const output = new ConsoleOutput({ stream, colors: true });
  output.startup({
    localUrl: "http://127.0.0.1:8787",
    logDirectory: "C:\\example\\logs\\20261110-15-14-03",
    copilotConfigPath: "C:\\Users\\example\\.copilot\\providers.json",
    models: [
      {
        api: "anthropic",
        baseUrl: "http://127.0.0.1:8787",
        deployment: "test-deployment",
        upstream: "https://example.invalid/anthropic/v1/messages",
        command: "copilot --model 'anthropic-proxy/test-deployment' --context long_context --reasoning-effort max",
      },
      {
        api: "openai",
        baseUrl: "http://127.0.0.1:8787/openai/v1",
        deployment: "test-gpt",
        upstream: "https://example.invalid/openai/v1/responses",
        command: "copilot --model 'openai-proxy/test-gpt' --context long_context --reasoning-effort max",
      },
    ],
  });
  output.log("[认证] 浏览器登录成功。");
  const plain = stripVTControlCharacters(stream.text);
  assert.match(stream.text, /\u001b\[\d+(?:;\d+)*m/);
  assert.match(plain, /Anthropic Proxy/);
  assert.match(plain, /─{20,}/);
  assert.match(plain, /文件日志.*已开启/);
  assert.match(plain, /本地密钥.*LOCAL_API_KEY/);
  assert.match(plain, /CLI 配置.*providers\.json/);
  const appLines = plain.split("\n").filter((line) => line.includes("App 配置"));
  assert.equal(appLines.length, 2);
  assert.match(appLines[0]!, /Prompt=1000000.*Output=64000.*Effort=max（会话选择）.*Image=On/);
  assert.match(appLines[1]!, /Prompt=922000.*Output=128000.*Effort=max（会话选择）.*Image=On/);
  assert.match(plain, /Provider {2}Anthropic · http:\/\/127\.0\.0\.1:8787\n/);
  assert.match(plain, /Provider {2}OpenAI（Responses API） · http:\/\/127\.0\.0\.1:8787\/openai\/v1\n/);
  assert.match(plain, /上游地址.*\/openai\/v1\/responses/);
  assert.match(plain, /CLI 启动.*copilot --model 'anthropic-proxy\/test-deployment' --context long_context --reasoning-effort max/);
  assert.match(plain, /CLI 启动.*copilot --model 'openai-proxy\/test-gpt' --context long_context --reasoning-effort max/);
  assert.doesNotMatch(plain, /GPT 代理/);
  assert.match(plain, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} - \[认证\]/);
  output.dispose();

  const redirected = new MemoryStream(false);
  const plainOutput = new ConsoleOutput({ stream: redirected, colors: true });
  plainOutput.startup({
    localUrl: "http://127.0.0.1:8787",
    models: [{ api: "anthropic", baseUrl: "http://127.0.0.1:8787", deployment: "test", upstream: "https://example.invalid" }],
  });
  assert.doesNotMatch(redirected.text, /\u001b/);
  assert.match(redirected.text, /文件日志.*未开启/);
  assert.match(redirected.text, /App 配置.*Prompt=1000000.*Effort=max（会话选择）/);
  assert.match(redirected.text, /GPT 代理.*未启用.*FOUNDRY_OPENAI_ENDPOINT/);
  assert.doesNotMatch(redirected.text, /CLI (?:配置|启动)/);
});

test("请求行显示客户端请求的模型以区分 Claude 与 GPT，模型名中的控制字符不会写入终端", () => {
  let now = new Date(2026, 11, 18, 9, 30, 0).getTime();
  const ui = createTestOutput({ now: () => now });
  const progress = ui.output.startRequest(1024, true);
  progress.received("xhigh", "gpt-6.3-astra");
  assert.equal(ui.frames.at(-1), "2026-12-18 09:30:00 - | 收到本地客户端请求：gpt-6.3-astra | 1.00k | xhigh effort，已用：0.0s，准备转发至 Foundry。");
  progress.forwarded();
  now += 1500;
  progress.finish(200, false);
  assert.equal(ui.stream.text, "2026-12-18 09:30:01 - 成功完成消息代理，请求：gpt-6.3-astra | 1.00k | xhigh effort，响应：0.00k | 1.5s\n");

  const unsafe = createTestOutput();
  const injected = unsafe.output.startRequest(0, true);
  injected.received("max", "evil\u001b[31m\nmodel");
  injected.finish(400, false);
  assert.doesNotMatch(unsafe.stream.text, /\u001b|evil\n/);
  assert.match(unsafe.stream.text, /请求：evilmodel \| 0\.00k \| max effort/);
  const unnamed = createTestOutput();
  const withoutModel = unnamed.output.startRequest(0, true);
  withoutModel.received("max", 42);
  withoutModel.finish(400, false);
  assert.match(unnamed.stream.text, /请求：0\.00k \| max effort/);
});

test("NO_COLOR 可以关闭终端颜色，仍保留可读文字", () => {
  const previous = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  try {
    const stream = new MemoryStream(true);
    const output = new ConsoleOutput({ stream });
    output.log("[认证] 浏览器登录成功。");
    assert.doesNotMatch(stream.text, /\u001b\[\d+(?:;\d+)*m/);
    assert.match(stream.text, /浏览器登录成功/);
    output.dispose();
  } finally {
    if (previous === undefined) {
      delete process.env.NO_COLOR;
    } else {
      process.env.NO_COLOR = previous;
    }
  }
});
