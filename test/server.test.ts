import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { readConfig, type Config } from "../src/config.js";
import type { ConsoleOutput } from "../src/console-output.js";
import type { FileLogger, RequestLogData, UpstreamErrorResponse } from "../src/file-logger.js";
import type { TimeoutScheduler } from "../src/idle-timeout.js";
import { createProxyServer } from "../src/server.js";
import { AzureAuthenticationError, type TokenProvider } from "../src/token-provider.js";
import { createTestOutput } from "./console-fixture.js";
import { createTestFileLogger } from "./file-log-fixture.js";
import { createTestTimeouts } from "./timeout-fixture.js";

const localKey = "test-local-key";
const headers = { "x-api-key": localKey, "content-type": "application/json" };
const message = { max_tokens: 32, messages: [{ role: "user", content: "OK" }] };

async function startProxy(t: TestContext, options: {
  fetch?: typeof globalThis.fetch;
  tokenProvider?: TokenProvider;
  config?: Partial<Config>;
  output?: ConsoleOutput;
  fileLogger?: FileLogger;
  scheduleTimeout?: TimeoutScheduler;
} = {}): Promise<string> {
  const config = {
    ...readConfig({
      LOCAL_API_KEY: localKey,
      FOUNDRY_ENDPOINT: "https://example.services.ai.azure.com/anthropic/v1/messages",
      AZURE_TENANT_ID: "test-tenant",
    }),
    ...options.config,
  };
  const output = options.output ?? createTestOutput().output;
  const server = createProxyServer(config, {
    tokenProvider: options.tokenProvider ?? { getToken: async () => "fake-entra-token", invalidate: () => {} },
    fetch: options.fetch ?? (async () => Response.json({ content: [{ type: "text", text: "OK" }] })),
    output,
    fileLogger: options.fileLogger,
    scheduleTimeout: options.scheduleTimeout,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => {
      output.dispose();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  }));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function post(base: string, body: unknown = message): Promise<Response> {
  return fetch(`${base}/v1/messages`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function loggedRequest(logger: FileLogger): Promise<RequestLogData> {
  await flush();
  await logger.flush();
  const files = await readdir(logger.directory);
  assert.equal(files.length, 1);
  return JSON.parse(await readFile(join(logger.directory, files[0]!), "utf8")) as RequestLogData;
}

test("本地存活检查不调用 Azure；模型接口需要 key 且只提供配置的模型", async (t) => {
  const base = await startProxy(t, {
    tokenProvider: { getToken: async () => { throw new Error("不应获取令牌"); }, invalidate: () => {} },
    fetch: async () => { throw new Error("不应调用上游"); },
  });
  assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: "ok" });
  const denied = await fetch(`${base}/v1/models`);
  assert.equal(denied.status, 401);
  await denied.text();
  const models = await (await fetch(`${base}/v1/models`, { headers })).json() as {
    data: { id: string }[];
    has_more: boolean;
  };
  assert.equal(models.data[0]?.id, "claude-opus-5-5");
  assert.equal(models.has_more, false);
  const detail = await fetch(`${base}/anthropic/v1/models/claude-opus-5-5`, { headers });
  assert.equal(detail.status, 200);
  await detail.text();
});

test("替换认证头，保留模型、工具调用、beta 和查询参数，并剔除不安全响应头", async (t) => {
  const payload = {
    ...message,
    model: "custom-deployment",
    stream: false,
    tools: [{ name: "read_file", description: "读取文件", input_schema: { type: "object" } }],
    thinking: { type: "adaptive" },
  };
  const result = { type: "message", content: [{ type: "tool_use", id: "tool-1", name: "read_file", input: {} }] };
  const base = await startProxy(t, {
    fetch: async (input, init) => {
      assert.equal(String(input), "https://example.services.ai.azure.com/anthropic/v1/messages?beta=true");
      const actual = new Headers(init?.headers);
      assert.equal(actual.get("authorization"), "Bearer fake-entra-token");
      assert.equal(actual.get("anthropic-version"), "2023-06-01");
      assert.equal(actual.get("anthropic-beta"), "test-beta");
      assert.equal(actual.get("x-api-key"), null);
      assert.equal(actual.get("api-key"), null);
      assert.equal(actual.get("cookie"), null);
      assert.equal(init?.redirect, "manual");
      assert.deepEqual(JSON.parse(init?.body as string), payload);
      return Response.json(result, {
        headers: {
          "request-id": "upstream-request",
          "content-encoding": "gzip",
          "content-length": "99999",
          "set-cookie": "must-not-forward=true",
        },
      });
    },
  });
  const response = await fetch(`${base}/anthropic/v1/messages?beta=true`, {
    method: "POST",
    headers: {
      ...headers,
      authorization: "Bearer client-value-must-not-forward",
      "api-key": "client-value-must-not-forward",
      cookie: "must-not-forward=true",
      "anthropic-beta": "test-beta",
    },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("request-id"), "upstream-request");
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), result);
});

test("接受本地 Bearer key，未提供模型时使用默认部署，并转发 token 计数接口", async (t) => {
  const base = await startProxy(t, {
    fetch: async (input, init) => {
      assert.equal(String(input), "https://example.services.ai.azure.com/anthropic/v1/messages/count_tokens");
      assert.equal(JSON.parse(init?.body as string).model, "claude-opus-5-5");
      return Response.json({ input_tokens: 12 });
    },
  });
  const response = await fetch(`${base}/messages/count_tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${localKey}`, "content-type": "application/json" },
    body: JSON.stringify({ messages: message.messages }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { input_tokens: 12 });
});

test("缺失或错误的本地 key 不触发令牌获取或上游调用", async (t) => {
  const base = await startProxy(t, {
    tokenProvider: { getToken: async () => { throw new Error("不应获取令牌"); }, invalidate: () => {} },
    fetch: async () => { throw new Error("不应调用上游"); },
  });
  for (const key of ["", "wrong-key"]) {
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify(message),
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json() as { error: { type: string } }).error.type, "authentication_error");
  }
});

test("在响应尚未完成时立即收到 SSE 首块，不缓冲完整回复", { timeout: 10_000 }, async (t) => {
  const ui = createTestOutput();
  const fileLogger = await createTestFileLogger(t);
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const first = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"你"}}\n\n';
  const last = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const base = await startProxy(t, {
    output: ui.output,
    fileLogger,
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        controller.enqueue(encoder.encode(first));
      },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  const response = await fetch(`${base}/v1/messages`, {
    method: "POST", headers, body: JSON.stringify({ ...message, stream: true }), signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  const reader = response.body!.getReader();
  const firstChunk = await reader.read();
  assert.equal(new TextDecoder().decode(firstChunk.value), first);
  assert.ok(ui.frames.some((message) => message.includes("Foundry服务器响应")));
  assert.equal(ui.stream.text, "");
  stream.enqueue(encoder.encode(last));
  stream.close();
  const tail: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) {
      break;
    }
    tail.push(next.value);
  }
  assert.equal(Buffer.concat(tail).toString("utf8"), last);
  await flush();
  const responseSize = ((Buffer.byteLength(first) + Buffer.byteLength(last)) / 1024).toFixed(2);
  assert.ok(ui.stream.text.includes(`响应：${responseSize}k | `));
  await fileLogger.flush();
  const files = await readdir(fileLogger.directory);
  assert.equal(files.length, 1);
  const data = JSON.parse(await readFile(join(fileLogger.directory, files[0]!), "utf8")) as RequestLogData;
  assert.equal(data.response, first + last);
});

test("客户端取消读取流时取消上游请求", { timeout: 10_000 }, async (t) => {
  let upstreamSignal!: AbortSignal;
  const base = await startProxy(t, {
    fetch: async (_input, init) => {
      upstreamSignal = init!.signal!;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: ping\ndata: {}\n\n"));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const response = await post(base, { ...message, stream: true });
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  if (!upstreamSignal.aborted) {
    await once(upstreamSignal, "abort", { signal: AbortSignal.timeout(5_000) });
  }
  assert.equal(upstreamSignal.aborted, true);
});

test("上游 401 后重新获取令牌且只重试一次", async (t) => {
  let acquisitions = 0;
  let calls = 0;
  const invalidated: string[] = [];
  const base = await startProxy(t, {
    tokenProvider: {
      getToken: async () => `fake-token-${++acquisitions}`,
      invalidate: (token) => { invalidated.push(token); },
    },
    fetch: async (_input, init) => {
      calls++;
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer fake-token-${calls}`);
      return Response.json({ error: { type: "authentication_error" } }, { status: 401 });
    },
  });
  const response = await post(base);
  assert.equal(response.status, 401);
  await response.text();
  assert.equal(calls, 2);
  assert.equal(acquisitions, 2);
  assert.deepEqual(invalidated, ["fake-token-1"]);
});

test("上游 429 状态、错误正文和限流头原样返回且不重试", async (t) => {
  let calls = 0;
  const fileLogger = await createTestFileLogger(t);
  const ui = createTestOutput();
  const result = { type: "error", error: { type: "rate_limit_error", message: "limited" } };
  const base = await startProxy(t, {
    fileLogger,
    output: ui.output,
    fetch: async () => {
      calls++;
      return Response.json(result, {
        status: 429,
        headers: { "retry-after": "5", "anthropic-ratelimit-requests-remaining": "0", "apim-request-id": "trace-1" },
      });
    },
  });
  const response = await post(base);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "5");
  assert.equal(response.headers.get("anthropic-ratelimit-requests-remaining"), "0");
  assert.equal(response.headers.get("apim-request-id"), "trace-1");
  assert.deepEqual(await response.json(), result);
  assert.equal(calls, 1);
  await flush();
  await fileLogger.flush();
  const files = await readdir(fileLogger.directory);
  const log = JSON.parse(await readFile(join(fileLogger.directory, files[0]!), "utf8")) as RequestLogData;
  const upstream = log.response as UpstreamErrorResponse;
  assert.equal(upstream.statusCode, 429);
  assert.equal(upstream.statusText, "Too Many Requests");
  assert.equal(upstream.headers["retry-after"], "5");
  assert.equal(upstream.headers["apim-request-id"], "trace-1");
  assert.deepEqual(upstream.body, result);
  assert.equal(log.proxyError, undefined);
  assert.match(ui.stream.text, /原因：上游 HTTP 429：limited/);
});

test("无效 JSON、非对象、错误模型类型和未知路由均不调用上游", async (t) => {
  const base = await startProxy(t, { fetch: async () => { throw new Error("不应调用上游"); } });
  for (const body of ["{", "null", "[]", '{"model":42}', '{"model":""}']) {
    const response = await fetch(`${base}/v1/messages`, { method: "POST", headers, body });
    assert.equal(response.status, 400);
    await response.text();
  }
  const unknown = await fetch(`${base}/v1/messages/batches`, { headers });
  assert.equal(unknown.status, 404);
  await unknown.text();
  const wrongMethod = await fetch(`${base}/v1/messages`, { headers });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
  await wrongMethod.text();
});

test("超限请求可以收到 413，而不是连接被直接重置", async (t) => {
  const base = await startProxy(t, {
    config: { maxRequestBodyBytes: 8 },
    fetch: async () => { throw new Error("不应调用上游"); },
  });
  const response = await post(base);
  assert.equal(response.status, 413);
  assert.equal((await response.json() as { error: { type: string } }).error.type, "request_too_large");
});

test("上游请求超时会被取消并返回 504", { timeout: 10_000 }, async (t) => {
  let cancelled = false;
  const clock = createTestTimeouts();
  const fileLogger = await createTestFileLogger(t);
  let notifySent!: () => void;
  const sent = new Promise<void>((resolve) => { notifySent = resolve; });
  const base = await startProxy(t, {
    scheduleTimeout: clock.schedule,
    fileLogger,
    fetch: async (_input, init) => new Promise<Response>((_resolve, reject) => {
      notifySent();
      init!.signal!.addEventListener("abort", () => {
        cancelled = true;
        reject(new Error("模拟取消"));
      }, { once: true });
    }),
  });
  const pending = post(base);
  await sent;
  clock.advance(600_000);
  const response = await pending;
  assert.equal(response.status, 504);
  await response.text();
  assert.equal(cancelled, true);
  await flush();
  await fileLogger.flush();
  const files = await readdir(fileLogger.directory);
  const log = JSON.parse(await readFile(join(fileLogger.directory, files[0]!), "utf8")) as RequestLogData;
  assert.equal(log.response, null);
  assert.equal(log.proxyError?.statusCode, 504);
  assert.equal(log.proxyError?.error.code, "UPSTREAM_IDLE_TIMEOUT");
  assert.equal(log.proxyError?.stage, "upstream-request");
  assert.match(log.proxyError!.message, /连续 10 分钟/);
  assert.equal(clock.pending, 0);
});

test("持续的上游字节让响应跨过十分钟总时长，完成后清理空闲任务", { timeout: 10_000 }, async (t) => {
  const clock = createTestTimeouts();
  const fileLogger = await createTestFileLogger(t);
  let upstreamSignal!: AbortSignal;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const chunk = "event: ping\ndata: {}\n\n";
  const base = await startProxy(t, {
    scheduleTimeout: clock.schedule,
    fileLogger,
    fetch: async (_input, init) => {
      upstreamSignal = init!.signal!;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(encoder.encode(chunk));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const response = await post(base, { ...message, stream: true });
  const reader = response.body!.getReader();
  await reader.read();
  for (let index = 0; index < 3; index++) {
    clock.advance(6 * 60_000);
    assert.equal(upstreamSignal.aborted, false);
    stream.enqueue(encoder.encode(chunk));
    assert.equal((await reader.read()).done, false);
  }
  stream.close();
  assert.equal((await reader.read()).done, true);
  const log = await loggedRequest(fileLogger);
  assert.equal(log.response, chunk.repeat(4));
  assert.equal(log.proxyError, undefined);
  assert.equal(clock.pending, 0);
});

test("开始 SSE 后连续十分钟无新字节会中断，日志保留实际 HTTP 200、部分内容及超时原因", { timeout: 10_000 }, async (t) => {
  const clock = createTestTimeouts();
  const fileLogger = await createTestFileLogger(t);
  const ui = createTestOutput();
  const chunk = "event: ping\ndata: {}\n\n";
  const base = await startProxy(t, {
    scheduleTimeout: clock.schedule,
    fileLogger,
    output: ui.output,
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(chunk));
      },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  const response = await post(base, { ...message, stream: true });
  const reader = response.body!.getReader();
  await reader.read();
  const pending = reader.read();
  clock.advance(600_000);
  await assert.rejects(pending);
  const log = await loggedRequest(fileLogger);
  assert.equal(log.response, chunk);
  assert.equal(log.proxyError?.statusCode, 200);
  assert.equal(log.proxyError?.responseStarted, true);
  assert.equal(log.proxyError?.error.code, "UPSTREAM_IDLE_TIMEOUT");
  assert.match(ui.stream.text, /消息代理已中断（HTTP 200）/);
  assert.match(ui.stream.text, /原因：上游连续 10 分钟未返回新字节/);
  assert.doesNotMatch(ui.stream.text, /成功完成/);
  assert.equal(clock.pending, 0);
});

test("502 返回和文件日志保留底层连接错误，诊断不会泄露 API key 或 Bearer token", async (t) => {
  const fileLogger = await createTestFileLogger(t);
  const ui = createTestOutput();
  const base = await startProxy(t, {
    fileLogger,
    output: ui.output,
    fetch: async () => {
      const cause = Object.assign(new Error(`Connect Timeout Error; key=${localKey}; Bearer fake-entra-token`), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      });
      throw new TypeError("fetch failed", { cause });
    },
  });
  const response = await post(base);
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.match(body, /UND_ERR_CONNECT_TIMEOUT/);
  assert.doesNotMatch(body, /fake-entra-token|test-local-key/);
  const log = await loggedRequest(fileLogger);
  assert.equal(log.response, null);
  assert.equal(log.proxyError?.statusCode, 502);
  assert.equal(log.proxyError?.stage, "upstream-request");
  assert.equal(log.proxyError?.error.name, "TypeError");
  assert.equal(log.proxyError?.error.cause?.code, "UND_ERR_CONNECT_TIMEOUT");
  assert.match(ui.stream.text, /原因：.*UND_ERR_CONNECT_TIMEOUT/);
  assert.doesNotMatch(JSON.stringify(log.proxyError), /fake-entra-token|test-local-key/);
});

test("上游流发生连接重置时保留底层原因，而不是误记为客户端主动取消", { timeout: 10_000 }, async (t) => {
  const fileLogger = await createTestFileLogger(t);
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const base = await startProxy(t, {
    fileLogger,
    fetch: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        controller.enqueue(new TextEncoder().encode("event: ping\ndata: {}\n\n"));
      },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  const response = await post(base, { ...message, stream: true });
  const reader = response.body!.getReader();
  await reader.read();
  const pending = reader.read();
  stream.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));
  await assert.rejects(pending);
  const log = await loggedRequest(fileLogger);
  assert.equal(log.proxyError?.error.cause?.code, "UND_ERR_SOCKET");
  assert.notEqual(log.proxyError?.error.code, "CLIENT_DISCONNECTED");
});

test("真正的上游 502 保留状态与原始正文，不与代理连接异常混淆", async (t) => {
  const fileLogger = await createTestFileLogger(t);
  const base = await startProxy(t, {
    fileLogger,
    fetch: async () => new Response("upstream gateway unavailable", {
      status: 502,
      headers: { "content-type": "text/plain", "request-id": "gateway-trace" },
    }),
  });
  const response = await post(base);
  assert.equal(response.status, 502);
  assert.equal(await response.text(), "upstream gateway unavailable");
  const log = await loggedRequest(fileLogger);
  const upstream = log.response as UpstreamErrorResponse;
  assert.equal(upstream.statusCode, 502);
  assert.equal(upstream.statusText, "Bad Gateway");
  assert.equal(upstream.body, "upstream gateway unavailable");
  assert.equal(upstream.headers["request-id"], "gateway-trace");
  assert.equal(log.proxyError, undefined);
});

test("代理自身拒绝无效请求时也记录明确原因，不把本地错误伪装成上游响应", async (t) => {
  const fileLogger = await createTestFileLogger(t);
  const base = await startProxy(t, {
    fileLogger,
    fetch: async () => { throw new Error("不应调用上游"); },
  });
  const response = await fetch(`${base}/v1/messages`, { method: "POST", headers, body: "{" });
  assert.equal(response.status, 400);
  await response.text();
  const log = await loggedRequest(fileLogger);
  assert.equal(log.request, "{");
  assert.equal(log.response, null);
  assert.equal(log.proxyError?.statusCode, 400);
  assert.equal(log.proxyError?.stage, "request");
  assert.match(log.proxyError!.message, /有效的 JSON/);
});

test("Azure 认证失败返回安全诊断；上游重定向不会跟随", async (t) => {
  const deniedBase = await startProxy(t, {
    tokenProvider: { getToken: async () => { throw new AzureAuthenticationError(); }, invalidate: () => {} },
  });
  const denied = await post(deniedBase);
  assert.equal(denied.status, 503);
  assert.match(await denied.text(), /浏览器登录/);

  let calls = 0;
  const fileLogger = await createTestFileLogger(t);
  const redirectBase = await startProxy(t, {
    fileLogger,
    fetch: async () => {
      calls++;
      return new Response(null, { status: 307, headers: { location: "https://must-not-follow.invalid" } });
    },
  });
  const response = await post(redirectBase);
  assert.equal(response.status, 502);
  assert.match(await response.text(), /重定向/);
  assert.equal(calls, 1);
  const log = await loggedRequest(fileLogger);
  assert.equal((log.response as UpstreamErrorResponse).statusCode, 307);
  assert.equal(log.proxyError?.statusCode, 502);
  assert.match(log.proxyError!.message, /重定向/);
});

test("请求发出后立即显示等待，完成时按实际 UTF-8 body 大小只保留一条汇总", async (t) => {
  const ui = createTestOutput();
  const rawBody = JSON.stringify({
    ...message,
    output_config: { effort: "medium" },
    messages: [{ role: "user", content: "你好，世界。".repeat(50) }],
  }, null, 2);
  const result = { content: [{ type: "text", text: "已经收到。".repeat(70) }] };
  let complete!: (response: Response) => void;
  let notifySent!: () => void;
  const sent = new Promise<void>((resolve) => { notifySent = resolve; });
  const base = await startProxy(t, {
    output: ui.output,
    fetch: async (_input, init) => {
      assert.equal(JSON.parse(init?.body as string).output_config.effort, "medium");
      notifySent();
      return new Promise<Response>((resolve) => { complete = resolve; });
    },
  });
  const pending = fetch(`${base}/v1/messages`, { method: "POST", headers, body: rawBody });
  await sent;
  const requestSize = (Buffer.byteLength(rawBody) / 1024).toFixed(2);
  assert.ok(ui.frames.some((line) => line.includes("收到本地客户端请求")));
  assert.ok(ui.frames.at(-1)!.includes(`已转发请求：claude-opus-5-5 | ${requestSize}k | medium effort`));
  assert.match(ui.frames.at(-1)!, /已用：\d+\.\ds，等待 Foundry 响应/);
  assert.equal(ui.stream.text, "");
  complete(Response.json(result));
  const response = await pending;
  await response.text();
  await flush();
  const responseSize = (Buffer.byteLength(JSON.stringify(result)) / 1024).toFixed(2);
  assert.match(ui.stream.text, new RegExp(`成功完成消息代理，请求：claude-opus-5-5 \\| ${requestSize}k \\| medium effort，响应：${responseSize}k \\| \\d+\\.\\ds`));
  assert.equal(ui.stream.text.trim().split("\n").length, 1);
  assert.doesNotMatch(ui.stream.text, /[0-9a-f]{8}-[0-9a-f-]{27,}/i);
});

test("转发前日志已保存客户端原始 JSON，完成后补齐上游 JSON，不记录认证头或本地探测", async (t) => {
  const fileLogger = await createTestFileLogger(t);
  let notifySent!: () => void;
  let complete!: (response: Response) => void;
  const sent = new Promise<void>((resolve) => { notifySent = resolve; });
  const base = await startProxy(t, {
    fileLogger,
    fetch: async (_input, init) => {
      assert.equal(JSON.parse(init?.body as string).model, "claude-opus-5-5");
      notifySent();
      return new Promise<Response>((resolve) => { complete = resolve; });
    },
  });
  const pending = post(base);
  await sent;
  await fileLogger.flush();
  const files = await readdir(fileLogger.directory);
  assert.equal(files.length, 1);
  const path = join(fileLogger.directory, files[0]!);
  const initial = JSON.parse(await readFile(path, "utf8")) as RequestLogData;
  assert.deepEqual(initial.request, message);
  assert.equal(initial.response, null);
  assert.equal(initial.timeTaken, 0);
  assert.equal(initial.endTime, null);
  const result = { content: [{ type: "text", text: "原始上游回复" }] };
  complete(Response.json(result));
  await (await pending).text();
  await flush();
  await fileLogger.flush();
  const text = await readFile(path, "utf8");
  const finished = JSON.parse(text) as RequestLogData;
  assert.deepEqual(finished.request, message);
  assert.deepEqual(finished.response, result);
  assert.match(finished.startTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.match(finished.endTime!, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.ok(finished.timeTaken >= 0);
  assert.doesNotMatch(text, /fake-entra-token|test-local-key|authorization|x-api-key/i);
  await (await fetch(`${base}/healthz`)).text();
  await (await fetch(`${base}/v1/models`, { headers })).text();
  await fileLogger.flush();
  assert.equal((await readdir(fileLogger.directory)).length, 1);
});

const gpt = { baseUrl: "https://example.services.ai.azure.com/openai", model: "gpt-6.3-astra", maxImages: 50 };

test("GPT 请求图片超过 Azure 上限时省略最早的一批，日志保留原始请求并记录说明", async (t) => {
  const ui = createTestOutput();
  const fileLogger = await createTestFileLogger(t);
  // Codex 的截图位于工具输出中，每轮都会完整重发。
  const input = Array.from({ length: 51 }, (_, id) => ({
    type: "custom_tool_call_output",
    call_id: `call-${id}`,
    output: [{ type: "input_text", text: `step ${id}` }, { type: "input_image", image_url: `data:image/png;base64,${id}` }],
  }));
  let forwarded!: { input: { output: { type: string }[] }[] };
  const base = await startProxy(t, {
    output: ui.output,
    fileLogger,
    config: { openai: gpt },
    fetch: async (_input, init) => {
      forwarded = JSON.parse(init?.body as string);
      return Response.json({ id: "resp_1", object: "response", output: [] });
    },
  });
  const response = await fetch(`${base}/openai/v1/responses`, { method: "POST", headers, body: JSON.stringify({ input }) });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(
    forwarded.input.map((item) => item.output[1]!.type),
    [...Array<string>(25).fill("input_text"), ...Array<string>(26).fill("input_image")],
  );
  const log = await loggedRequest(fileLogger);
  assert.deepEqual(log.notes, ["已省略最早的 25 张图片（单次请求最多 50 张）"]);
  assert.equal(JSON.stringify(log.request).match(/input_image/g)?.length, 51);
  assert.match(ui.stream.text, /成功完成消息代理，.*，已省略最早的 25 张图片（单次请求最多 50 张）/);
});

test("客户端收到终止事件后立即断开按正常完成记录；终止事件前断开仍记为中断", { timeout: 10_000 }, async (t) => {
  const encoder = new TextEncoder();
  // 正文里出现的事件名文本不应被当作终止事件。
  const delta = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"event: response.completed\\n"}\n\n';
  const terminal = 'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n';
  for (const closeAfterTerminal of [true, false]) {
    const ui = createTestOutput();
    const fileLogger = await createTestFileLogger(t);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let upstreamSignal!: AbortSignal;
    const base = await startProxy(t, {
      output: ui.output,
      fileLogger,
      config: { openai: gpt },
      fetch: async (_input, init) => {
        upstreamSignal = init!.signal!;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(encoder.encode(delta));
          },
        }), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const response = await fetch(`${base}/openai/v1/responses`, {
      method: "POST", headers, body: JSON.stringify({ input: "OK", stream: true }), signal: AbortSignal.timeout(5_000),
    });
    const reader = response.body!.getReader();
    let received = new TextDecoder().decode((await reader.read()).value);
    if (closeAfterTerminal) {
      // 终止事件被拆成两块到达，上游随后保持连接不关闭，模拟 Codex 收到 response.completed 就断开。
      stream.enqueue(encoder.encode(terminal.slice(0, 15)));
      stream.enqueue(encoder.encode(terminal.slice(15)));
      while (!received.includes('"type":"response.completed"')) {
        received += new TextDecoder().decode((await reader.read()).value);
      }
    }
    await reader.cancel();
    if (!upstreamSignal.aborted) {
      await once(upstreamSignal, "abort", { signal: AbortSignal.timeout(5_000) });
    }
    const log = await loggedRequest(fileLogger);
    if (closeAfterTerminal) {
      assert.equal(log.proxyError, undefined);
      assert.equal(log.response, delta + terminal);
      assert.match(ui.stream.text, /成功完成消息代理/);
    } else {
      assert.equal(log.proxyError?.error.code, "CLIENT_DISCONNECTED");
      assert.match(ui.stream.text, /消息代理已中断/);
    }
  }
});

test("GPT 请求转发到 Foundry Responses API：替换认证头、不附加 Anthropic 头，未提供模型时使用 GPT 部署", async (t) => {
  const ui = createTestOutput();
  const payload = { input: "OK", reasoning: { effort: "xhigh" }, store: false };
  const result = { id: "resp_1", object: "response", output: [] };
  const base = await startProxy(t, {
    output: ui.output,
    config: { openai: gpt },
    fetch: async (input, init) => {
      assert.equal(String(input), "https://example.services.ai.azure.com/openai/v1/responses");
      const actual = new Headers(init?.headers);
      assert.equal(actual.get("authorization"), "Bearer fake-entra-token");
      assert.equal(actual.get("anthropic-version"), null);
      assert.equal(actual.get("anthropic-beta"), null);
      assert.equal(actual.get("x-api-key"), null);
      assert.equal(actual.get("api-key"), null);
      assert.equal(init?.redirect, "manual");
      assert.deepEqual(JSON.parse(init?.body as string), { ...payload, model: "gpt-6.3-astra" });
      return Response.json(result, { headers: { "x-request-id": "upstream-request", "x-ratelimit-remaining-tokens": "100" } });
    },
  });
  const response = await fetch(`${base}/openai/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${localKey}`, "content-type": "application/json", "anthropic-beta": "must-not-forward" },
    body: JSON.stringify(payload),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-request-id"), "upstream-request");
  assert.equal(response.headers.get("x-ratelimit-remaining-tokens"), "100");
  assert.deepEqual(await response.json(), result);
  await flush();
  assert.match(ui.stream.text, /成功完成消息代理，请求：gpt-6\.3-astra \| \d+\.\d{2}k \| xhigh effort/);
});

test("GPT 流式响应立即转发首块，并保留客户端指定的部署名", { timeout: 10_000 }, async (t) => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const first = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你"}\n\n';
  const last = 'event: response.completed\ndata: {"type":"response.completed"}\n\n';
  const base = await startProxy(t, {
    config: { openai: gpt },
    fetch: async (_input, init) => {
      assert.equal(JSON.parse(init?.body as string).model, "other-gpt-deployment");
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(encoder.encode(first));
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const response = await fetch(`${base}/openai/v1/responses`, {
    method: "POST", headers, body: JSON.stringify({ model: "other-gpt-deployment", input: "OK", stream: true }), signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), first);
  stream.enqueue(encoder.encode(last));
  stream.close();
  assert.equal(new TextDecoder().decode((await reader.read()).value), last);
  assert.equal((await reader.read()).done, true);
});

test("GPT 路由使用 OpenAI 错误格式；未启用或接口不存在时不调用上游，Claude 路由不受影响", async (t) => {
  const forbidden = {
    tokenProvider: { getToken: async (): Promise<string> => { throw new Error("不应获取令牌"); }, invalidate: () => {} },
    fetch: async (): Promise<Response> => { throw new Error("不应调用上游"); },
  };
  const disabled = await startProxy(t, forbidden);
  const missing = await fetch(`${disabled}/openai/v1/responses`, { method: "POST", headers, body: JSON.stringify({ input: "OK" }) });
  assert.equal(missing.status, 404);
  const missingBody = await missing.json() as { type?: string; error: { message: string } };
  assert.equal(missingBody.type, undefined);
  assert.match(missingBody.error.message, /FOUNDRY_OPENAI_ENDPOINT/);

  const base = await startProxy(t, { ...forbidden, config: { openai: gpt } });
  const denied = await fetch(`${base}/openai/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-key" },
    body: JSON.stringify({ input: "OK" }),
  });
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), {
    error: { message: "本地 API key 无效，请与 LOCAL_API_KEY 保持一致。", type: "authentication_error", param: null, code: null },
  });
  for (const path of ["/openai/v1/chat/completions", "/openai/v1/models", "/openai/v1/messages"]) {
    const response = await fetch(`${base}${path}`, { method: "POST", headers, body: "{}" });
    assert.equal(response.status, 404);
    assert.match((await response.json() as { error: { message: string } }).error.message, /\/openai\/v1\/responses/);
  }
  const wrongMethod = await fetch(`${base}/openai/v1/responses`, { headers });
  assert.equal(wrongMethod.status, 405);
  await wrongMethod.text();
  const claudeRoute = await fetch(`${base}/v1/responses`, { method: "POST", headers, body: "{}" });
  assert.equal(claudeRoute.status, 404);
  assert.equal((await claudeRoute.json() as { type: string }).type, "error");
});
