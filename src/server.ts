import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Config } from "./config.js";
import { consoleOutput, type ConsoleOutput, type RequestProgress } from "./console-output.js";
import type { FileLogger, RequestFileLog, UpstreamResponseInfo } from "./file-logger.js";
import { describeError, errorSummary, redactDiagnostic, upstreamErrorReason, type ProxyErrorRecord } from "./error-diagnostics.js";
import { createIdleTimeout, upstreamIdleTimeoutMs, UpstreamIdleTimeoutError, type TimeoutScheduler } from "./idle-timeout.js";
import { omitOldestImages } from "./image-limit.js";
import type { ApiKind } from "./model-preferences.js";
import { AzureAuthenticationError, type TokenProvider } from "./token-provider.js";
import { createUpstreamClient } from "./upstream-client.js";

interface Dependencies {
  tokenProvider: TokenProvider;
  fetch?: typeof globalThis.fetch;
  output?: ConsoleOutput;
  fileLogger?: FileLogger;
  scheduleTimeout?: TimeoutScheduler;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const responseHeaders = new Set([
  "content-type",
  "request-id",
  "x-request-id",
  "apim-request-id",
  "retry-after",
  "retry-after-ms",
  "x-ms-retry-after-ms",
]);

function sendJson(response: ServerResponse, status: number, body: unknown): number {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  const encoded = JSON.stringify(body);
  response.end(encoded);
  return Buffer.byteLength(encoded);
}

function sendError(response: ServerResponse, status: number, type: string, message: string, requestId: string, api: ApiKind): number {
  return sendJson(response, status, api === "openai"
    ? { error: { message, type, param: null, code: null } }
    : { type: "error", error: { type, message }, request_id: requestId });
}

function hasValidKey(request: IncomingMessage, expected: string): boolean {
  const bearer = request.headers.authorization?.match(/^Bearer[ \t]+(.+)$/i)?.[1];
  const supplied = request.headers["x-api-key"] ?? request.headers["api-key"] ?? bearer;
  if (typeof supplied !== "string") {
    return false;
  }
  const actualBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) {
      onAbort();
    }
  });
}

function requestedEffort(api: ApiKind, body: Record<string, unknown>): unknown {
  const settings = api === "openai" ? body.reasoning : body.output_config;
  return typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>).effort : undefined;
}

function readJson(request: IncomingMessage, limit: number, signal: AbortSignal, progress: RequestProgress, fileLog?: RequestFileLog): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let length = 0;
    const chunks: Buffer[] = [];

    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown) => {
      cleanup();
      // 不直接销毁请求，否则客户端可能收不到 400/413 等错误响应。
      request.resume();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      length += chunk.length;
      progress.setRequestBytes(length);
      fileLog?.appendRequest(chunk);
      if (length > limit) {
        fail(new HttpError(413, "request_too_large", "请求体超过 MAX_REQUEST_BODY_MB 限制。"));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      void fileLog?.requestReceived();
      try {
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw new Error();
        }
        resolve(body as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, "invalid_request_error", "请求体必须是有效的 JSON 对象。"));
      }
    };
    const onError = () => fail(new HttpError(400, "invalid_request_error", "读取请求体失败。"));
    const onAbort = () => fail(signal.reason);

    if (signal.aborted) {
      onAbort();
      return;
    }
    if (Number(request.headers["content-length"]) > limit) {
      fail(new HttpError(413, "request_too_large", "请求体超过 MAX_REQUEST_BODY_MB 限制。"));
      return;
    }
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function makeUpstreamHeaders(request: IncomingMessage, token: string, api: ApiKind): Headers {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "accept-encoding": "identity",
  });
  // 只透传协议相关头；本地 key、Cookie 和客户端 Authorization 绝不能发往 Azure。
  for (const name of api === "openai" ? ["accept"] : ["accept", "anthropic-version", "anthropic-beta"]) {
    const value = request.headers[name];
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  if (api === "anthropic" && !headers.has("anthropic-version")) {
    headers.set("anthropic-version", "2023-06-01");
  }
  return headers;
}

// SSE 终止事件。事件名必须位于行首，JSON 字符串内的同名文本不会误判。
const terminalEvent = /\n(?:event: ?(?:response\.(?:completed|incomplete|failed)|message_stop)\r?\n|data: ?\{"type": ?"(?:response\.(?:completed|incomplete|failed)|message_stop)")/;

function createTerminalEventDetector(onTerminalEvent: () => void): (chunk: Buffer) => void {
  let tail = "\n";
  let found = false;
  return (chunk) => {
    if (found) {
      return;
    }
    // 保留上一块末尾，避免终止事件恰好被拆在两个数据块之间。
    const text = tail + chunk.toString("latin1");
    if (terminalEvent.test(text)) {
      found = true;
      onTerminalEvent();
      return;
    }
    tail = text.slice(-64);
  };
}

function responseInfo(upstream: Response): UpstreamResponseInfo {
  return {
    statusCode: upstream.status,
    statusText: upstream.statusText || STATUS_CODES[upstream.status] || "",
    headers: Object.fromEntries([...upstream.headers].filter(([name]) =>
      responseHeaders.has(name) || name.startsWith("anthropic-ratelimit-") || name.startsWith("x-ratelimit-"),
    )),
  };
}

async function copyResponse(
  upstream: Response,
  response: ServerResponse | undefined,
  signal: AbortSignal,
  progress: RequestProgress,
  onActivity: () => void,
  fileLog?: RequestFileLog,
  onTerminalEvent?: () => void,
): Promise<string> {
  // 只认成功的 SSE 流；上游错误响应仍按失败记录。
  const detectTerminalEvent = onTerminalEvent && upstream.status === 200 && upstream.headers.get("content-type")?.includes("text/event-stream")
    ? createTerminalEventDetector(onTerminalEvent)
    : undefined;
  if (response) {
    response.statusCode = upstream.status;
    for (const [name, value] of Object.entries(responseInfo(upstream).headers)) {
      response.setHeader(name, value);
    }
    // fetch 可能已经解压响应，因此不复制上游 content-length 和 content-encoding。
    response.setHeader("cache-control", "no-store");
    if (upstream.headers.get("content-type")?.includes("text/event-stream")) {
      response.setHeader("cache-control", "no-cache, no-transform");
      response.setHeader("x-accel-buffering", "no");
      response.flushHeaders();
    }
  }
  const preview: Buffer[] = [];
  let previewLength = 0;
  if (upstream.body) {
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (chunk.length > 0) {
          onActivity();
        }
        if (response) {
          progress.addResponseBytes(chunk.length);
        }
        if (upstream.status !== 200 && previewLength < 8192) {
          const part = chunk.subarray(0, 8192 - previewLength);
          preview.push(part);
          previewLength += part.length;
        }
        fileLog?.appendResponse(chunk);
        detectTerminalEvent?.(chunk);
        callback(null, chunk);
      },
    });
    const destination = response ?? new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    await pipeline(Readable.fromWeb(upstream.body), counter, destination, { signal });
  } else {
    response?.end();
  }
  return Buffer.concat(preview).toString("utf8");
}

export function createProxyServer(config: Config, dependencies: Dependencies): Server {
  const upstreamClient = dependencies.fetch ? undefined : createUpstreamClient();
  const upstreamFetch = dependencies.fetch ?? upstreamClient!.fetch;
  const output = dependencies.output ?? consoleOutput;
  const model = {
    id: config.defaultModel,
    type: "model",
    display_name: config.defaultModel,
    created_at: new Date().toISOString(),
  };

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    let fileLog: RequestFileLog | undefined;
    const requestId = randomUUID();
    const declaredBytes = Number(request.headers["content-length"]);
    const progress = output.startRequest(
      Number.isSafeInteger(declaredBytes) && declaredBytes >= 0 ? declaredBytes : 0,
      request.method === "POST",
    );
    const controller = new AbortController();
    const idle = createIdleTimeout(() => controller.abort(new UpstreamIdleTimeoutError()), dependencies.scheduleTimeout);
    let stage: ProxyErrorRecord["stage"] = "request";
    let api: ApiKind = "anthropic";
    const secrets = new Set([config.localApiKey]);
    // 已向客户端转发 SSE 终止事件。Codex 收到 response.completed 后会立即断开连接，此后的断开不算失败。
    let completed = false;
    const onDisconnect = () => {
      if (!response.writableFinished && !controller.signal.aborted) {
        controller.abort(completed
          ? Object.assign(new Error("客户端在收到完整响应后断开连接。"), { code: "CLIENT_CLOSED" })
          : Object.assign(new Error("客户端在消息完成前断开连接。"), { code: "CLIENT_DISCONNECTED" }));
      }
    };
    request.once("aborted", onDisconnect);
    response.once("close", onDisconnect);
    response.setHeader("x-local-request-id", requestId);

    try {
      const localUrl = new URL(request.url ?? "/", "http://localhost");
      const path = localUrl.pathname.replace(/\/+$/, "") || "/";
      if (path === "/healthz" && request.method === "GET") {
        progress.setResponseBytes(sendJson(response, 200, { status: "ok" }));
        return;
      }
      api = /^\/openai(?:\/|$)/.test(path) ? "openai" : "anthropic";
      if (!hasValidKey(request, config.localApiKey)) {
        throw new HttpError(401, "authentication_error", "本地 API key 无效，请与 LOCAL_API_KEY 保持一致。");
      }
      const target = api === "openai" ? config.openai : { baseUrl: config.foundryBaseUrl, model: config.defaultModel };
      if (!target) {
        throw new HttpError(404, "not_found_error", "未设置 FOUNDRY_OPENAI_ENDPOINT，GPT 代理未启用。");
      }

      const route = api === "openai"
        ? path.replace(/^\/openai/, "").replace(/^\/v1(?=\/|$)/, "")
        : path.replace(/^\/anthropic(?=\/)/, "").replace(/^\/v1(?=\/)/, "");
      if (api === "anthropic" && (route === "/models" || route.startsWith("/models/"))) {
        if (request.method !== "GET") {
          response.setHeader("allow", "GET");
          throw new HttpError(405, "invalid_request_error", "此接口仅支持 GET。");
        }
        if (route === "/models") {
          progress.setResponseBytes(sendJson(response, 200, { data: [model], has_more: false, first_id: model.id, last_id: model.id }));
        } else {
          let requestedModel: string;
          try {
            requestedModel = decodeURIComponent(route.slice("/models/".length));
          } catch {
            throw new HttpError(400, "invalid_request_error", "模型 ID 编码无效。");
          }
          if (requestedModel !== model.id) {
            throw new HttpError(404, "not_found_error", "模型未在 DEFAULT_MODEL 中配置。");
          }
          progress.setResponseBytes(sendJson(response, 200, model));
        }
        return;
      }

      if (!(api === "openai" ? ["/responses"] : ["/messages", "/messages/count_tokens"]).includes(route)) {
        throw new HttpError(404, "not_found_error", api === "openai"
          ? "接口不存在；请使用 /openai/v1/responses。"
          : "接口不存在；请使用 /v1/messages 或 /v1/models。");
      }
      if (request.method !== "POST") {
        response.setHeader("allow", "POST");
        throw new HttpError(405, "invalid_request_error", "此接口仅支持 POST。");
      }
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
        throw new HttpError(415, "invalid_request_error", "Content-Type 必须是 application/json。");
      }
      if (request.headers["content-encoding"] && request.headers["content-encoding"] !== "identity") {
        throw new HttpError(415, "invalid_request_error", "不支持压缩的请求体。");
      }

      fileLog = dependencies.fileLogger?.startRequest(startedAt);
      const body = await readJson(request, config.maxRequestBodyBytes, controller.signal, progress, fileLog);
      if (body.model === undefined) {
        body.model = target.model;
      }
      progress.received(requestedEffort(api, body), body.model);
      if (typeof body.model !== "string" || !body.model.trim()) {
        throw new HttpError(400, "invalid_request_error", "model 必须是非空字符串。");
      }
      if (api === "openai" && config.openai) {
        const omitted = omitOldestImages(body, config.openai.maxImages);
        if (omitted > 0) {
          const note = `已省略最早的 ${omitted} 张图片（单次请求最多 ${config.openai.maxImages} 张）`;
          progress.note(note);
          fileLog?.note(note);
        }
      }
      const upstreamUrl = new URL(`${target.baseUrl}/v1${route}`);
      upstreamUrl.search = localUrl.search;
      const encodedBody = JSON.stringify(body);

      const send = async (token: string) => {
        controller.signal.throwIfAborted();
        stage = "upstream-request";
        progress.forwarded();
        idle.reset();
        const upstream = await abortable(upstreamFetch(upstreamUrl, {
          method: "POST",
          headers: makeUpstreamHeaders(request, token, api),
          body: encodedBody,
          redirect: "manual",
          signal: controller.signal,
        }), controller.signal);
        idle.reset();
        stage = "upstream-response";
        fileLog?.responseReceived(upstream.headers.get("content-type"), responseInfo(upstream));
        return upstream;
      };

      stage = "authentication";
      let token = await abortable(dependencies.tokenProvider.getToken(), controller.signal);
      secrets.add(token);
      let upstream = await send(token);
      if (upstream.status === 401) {
        await copyResponse(upstream, undefined, controller.signal, progress, idle.reset, fileLog);
        dependencies.tokenProvider.invalidate(token);
        stage = "authentication";
        token = await abortable(dependencies.tokenProvider.getToken(), controller.signal);
        secrets.add(token);
        upstream = await send(token);
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        await copyResponse(upstream, undefined, controller.signal, progress, idle.reset, fileLog);
        throw new HttpError(502, "api_error", `Foundry 返回了重定向，请检查 ${api === "openai" ? "FOUNDRY_OPENAI_ENDPOINT" : "FOUNDRY_ENDPOINT"}；代理不会跟随重定向。`);
      }
      progress.responseReceived();
      const errorPreview = await copyResponse(upstream, response, controller.signal, progress, idle.reset, fileLog, () => {
        completed = true;
      });
      if (upstream.status !== 200) {
        progress.fail(upstreamErrorReason(upstream.status, responseInfo(upstream).statusText, errorPreview, secrets));
      }
    } catch (error) {
      if (completed) {
        // 终止事件已转发，响应在协议上已经完整；之后的断开或上游收尾异常都不影响客户端。
        response.destroy();
        return;
      }
      const failedStage = stage as ProxyErrorRecord["stage"];
      const timedOut = controller.signal.reason instanceof UpstreamIdleTimeoutError;
      const failure = timedOut || (controller.signal.aborted && error instanceof Error && error.name === "AbortError")
        ? controller.signal.reason : error;
      const details = describeError(failure, secrets);
      const status = timedOut ? 504 : error instanceof HttpError ? error.status : error instanceof AzureAuthenticationError ? 503 : 502;
      const message = timedOut || error instanceof HttpError || error instanceof AzureAuthenticationError
        ? redactDiagnostic((failure as Error).message, secrets)
        : `${failedStage === "upstream-response" ? "上游响应转发失败" : "请求处理失败"}：${errorSummary(details)}`;
      const record: ProxyErrorRecord = {
        statusCode: response.headersSent ? response.statusCode : response.destroyed ? null : status,
        responseStarted: response.headersSent,
        stage: failedStage,
        message,
        error: details,
      };
      fileLog ??= dependencies.fileLogger?.startRequest(startedAt);
      fileLog?.recordProxyError(record);
      progress.fail(message);
      if (response.destroyed) {
        return;
      }
      if (response.headersSent) {
        // 流式响应已经开始后不能再写入 JSON 错误，否则会破坏 SSE 协议。
        response.destroy();
        return;
      }
      request.resume();
      response.setHeader("connection", "close");
      progress.setResponseBytes(sendError(response, status, error instanceof HttpError ? error.type : "api_error", message, requestId, api));
    } finally {
      const endedAt = Date.now();
      idle.dispose();
      request.off("aborted", onDisconnect);
      response.off("close", onDisconnect);
      progress.finish(response.headersSent ? response.statusCode : undefined, response.destroyed && !response.writableFinished && !completed);
      await fileLog?.finish(endedAt);
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });
  server.requestTimeout = upstreamIdleTimeoutMs;
  server.headersTimeout = 60_000;
  server.once("close", () => {
    void upstreamClient?.close().catch((error: unknown) => {
      output.error(`关闭上游连接失败：${errorSummary(describeError(error, [config.localApiKey]))}`);
    });
  });
  return server;
}
