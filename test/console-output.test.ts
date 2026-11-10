import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { ConsoleOutput } from "../src/console-output.js";
import { createTestOutput, MemoryStream } from "./console-fixture.js";

test("请求状态在同一动态区域变化，每 100ms 更新等待秒数，最终仅保留一条汇总", () => {
  let now = new Date(2026, 10, 10, 14, 3, 2).getTime();
  const ui = createTestOutput({ now: () => now });
  const progress = ui.output.startRequest(829, true);
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:02 - 收到本地客户端请求（0.81k），请求effort值：待解析，将转发至服务器。");
  progress.received("max");
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:02 - 收到本地客户端请求（0.81k），请求effort值：max，将转发至服务器。");
  progress.forwarded();
  assert.equal(ui.interval, 100);
  now += 100;
  ui.tick();
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:02 - 已转发请求至服务器（0.81k），请求effort值：max，等待响应中（0.1s）...");
  now += 2900;
  progress.responseReceived();
  progress.addResponseBytes(1382);
  assert.equal(ui.frames.at(-1), "2026-11-10 14:03:05 - 收到服务器响应（1.35k），请求effort值：max，将转发至客户端。");
  now += 300;
  progress.finish(200, false);
  assert.equal(ui.stream.text, "2026-11-10 14:03:05 - 成功完成消息代理，请求effort值：max，请求大小：0.81k，响应大小：1.35k，总用时：3.3s\n");
  assert.equal(ui.refreshing, false);
  assert.ok(ui.clears > 0);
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
  assert.match(ui.frames.at(-1)!, /请求至服务器（1.00k）/);
  assert.match(ui.frames.at(-1)!, /请求effort值：medium/);
  assert.doesNotMatch(ui.frames.at(-1)!, /请求effort值：max/);
  assert.doesNotMatch(ui.frames.at(-1)!, /2.00k/);
  ui.output.log("[认证] 令牌续期成功。");
  ui.output.error("服务错误诊断");
  assert.match(ui.frames.at(-1)!, /等待响应中（0.2s）/);
  assert.equal(errors.text, "2026-11-10 14:03:02 - 服务错误诊断\n");
  assert.doesNotMatch(ui.stream.text, /服务错误诊断/);
  first.finish(200, false);
  assert.equal(ui.stream.text.match(/成功完成消息代理/g)?.length, 2);
  assert.equal(ui.stream.text.match(/请求effort值：max/g)?.length, 1);
  assert.equal(ui.stream.text.match(/请求effort值：medium/g)?.length, 1);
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
  assert.match(ui.stream.text, /请求大小：1.00k，响应大小：2.00k/);
  assert.match(ui.stream.text, /请求effort值：未指定/);
  assert.doesNotMatch(ui.stream.text, /\u001b/);
});

test("错误和中断不显示成功，完成后停止终端刷新", () => {
  const ui = createTestOutput();
  const failed = ui.output.startRequest();
  failed.forwarded();
  failed.finish(429, false);
  const aborted = ui.output.startRequest(0, true);
  aborted.forwarded();
  aborted.finish(undefined, true);
  assert.match(ui.stream.text, /消息代理失败（HTTP 429）/);
  assert.match(ui.stream.text, /消息代理已中断/);
  assert.match(ui.stream.text, /请求effort值：未解析/);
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
    assert.ok(ui.stream.text.includes(`请求effort值：${expected}`));
    assert.doesNotMatch(ui.stream.text, /private-value|\u001b/);
  }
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
    model: "test-deployment",
    upstream: "https://example.invalid/anthropic/v1/messages",
    logDirectory: "C:\\example\\logs\\20261110-15-14-03",
    copilot: {
      configPath: "C:\\Users\\example\\.copilot\\providers.json",
      command: "copilot --model 'anthropic-proxy/test-deployment' --context long_context --reasoning-effort max",
    },
  });
  output.log("[认证] 浏览器登录成功。");
  const plain = stripVTControlCharacters(stream.text);
  assert.match(stream.text, /\u001b\[\d+(?:;\d+)*m/);
  assert.match(plain, /Anthropic Proxy/);
  assert.match(plain, /─{20,}/);
  assert.match(plain, /文件日志.*已开启/);
  assert.match(plain, /本地密钥.*LOCAL_API_KEY/);
  const appLines = plain.split("\n").filter((line) => line.includes("App 配置"));
  assert.equal(appLines.length, 1);
  assert.match(appLines[0]!, /Prompt=1000000.*Output=64000.*Effort=max（会话选择）.*Image=On/);
  assert.match(plain, /CLI 配置.*providers\.json/);
  assert.match(plain, /CLI 启动.*copilot --model 'anthropic-proxy\/test-deployment' --context long_context --reasoning-effort max/);
  assert.match(plain, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} - \[认证\]/);
  output.dispose();

  const redirected = new MemoryStream(false);
  const plainOutput = new ConsoleOutput({ stream: redirected, colors: true });
  plainOutput.startup({ localUrl: "http://127.0.0.1:8787", model: "test", upstream: "https://example.invalid" });
  assert.doesNotMatch(redirected.text, /\u001b/);
  assert.match(redirected.text, /文件日志.*未开启/);
  assert.match(redirected.text, /App 配置.*Prompt=1000000.*Effort=max（会话选择）/);
  assert.doesNotMatch(redirected.text, /CLI 启动/);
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
