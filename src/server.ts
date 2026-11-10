import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Config } from "./config.js";
import { consoleOutput, type ConsoleOutput, type RequestProgress } from "./console-output.js";
import type { FileLogger, RequestFileLog } from "./file-logger.js";
import { AzureAuthenticationError, type TokenProvider } from "./token-provider.js";

interface Dependencies {
  tokenProvider: TokenProvider;
  fetch?: typeof globalThis.fetch;
  output?: ConsoleOutput;
  fileLogger?: FileLogger;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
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

function sendError(response: ServerResponse, status: number, type: string, message: string, requestId: string): number {
  return sendJson(response, status, {
    type: "error",
    error: { type, message },
    request_id: requestId,
  });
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
        const payload = body as Record<string, unknown>;
        const outputConfig = payload.output_config;
        progress.received(
          typeof outputConfig === "object" && outputConfig !== null
            ? (outputConfig as Record<string, unknown>).effort
            : undefined,
        );
        resolve(payload);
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

function makeUpstreamHeaders(request: IncomingMessage, token: string): Headers {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "accept-encoding": "identity",
  });
  // 只透传协议相关头；本地 key、Cookie 和客户端 Authorization 绝不能发往 Azure。
  for (const name of ["accept", "anthropic-version", "anthropic-beta"]) {
    const value = request.headers[name];
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  if (!headers.has("anthropic-version")) {
    headers.set("anthropic-version", "2023-06-01");
  }
  return headers;
}

async function copyResponse(upstream: Response, response: ServerResponse, signal: AbortSignal, progress: RequestProgress, fileLog?: RequestFileLog): Promise<void> {
  response.statusCode = upstream.status;
  for (const [name, value] of upstream.headers) {
    if (responseHeaders.has(name) || name.startsWith("anthropic-ratelimit-") || name.startsWith("x-ratelimit-")) {
      response.setHeader(name, value);
    }
  }
  // fetch 可能已经解压响应，因此不复制上游 content-length 和 content-encoding。
  response.setHeader("cache-control", "no-store");
  if (upstream.headers.get("content-type")?.includes("text/event-stream")) {
    response.setHeader("cache-control", "no-cache, no-transform");
    response.setHeader("x-accel-buffering", "no");
    response.flushHeaders();
  }
  if (upstream.body) {
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        progress.addResponseBytes(chunk.length);
        fileLog?.appendResponse(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(upstream.body), counter, response, { signal });
  } else {
    response.end();
  }
}

export function createProxyServer(config: Config, dependencies: Dependencies): Server {
  const upstreamFetch = dependencies.fetch ?? globalThis.fetch;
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
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error("请求超时"));
    }, config.requestTimeoutMs);
    timer.unref();
    const onDisconnect = () => {
      if (!response.writableFinished) {
        controller.abort(new Error("客户端已断开连接"));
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
      if (!hasValidKey(request, config.localApiKey)) {
        throw new HttpError(401, "authentication_error", "本地 API key 无效，请与 LOCAL_API_KEY 保持一致。");
      }

      const route = path.replace(/^\/anthropic(?=\/)/, "").replace(/^\/v1(?=\/)/, "");
      if (route === "/models" || route.startsWith("/models/")) {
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

      if (route !== "/messages" && route !== "/messages/count_tokens") {
        throw new HttpError(404, "not_found_error", "接口不存在；请使用 /v1/messages 或 /v1/models。");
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
        body.model = config.defaultModel;
      }
      if (typeof body.model !== "string" || !body.model.trim()) {
        throw new HttpError(400, "invalid_request_error", "model 必须是非空字符串。");
      }
      const upstreamUrl = new URL(`${config.foundryBaseUrl}/v1${route}`);
      upstreamUrl.search = localUrl.search;
      const encodedBody = JSON.stringify(body);

      const send = async (token: string) => {
        controller.signal.throwIfAborted();
        progress.forwarded();
        return upstreamFetch(upstreamUrl, {
          method: "POST",
          headers: makeUpstreamHeaders(request, token),
          body: encodedBody,
          redirect: "manual",
          signal: controller.signal,
        });
      };

      let token = await abortable(dependencies.tokenProvider.getToken(), controller.signal);
      let upstream = await send(token);
      if (upstream.status === 401) {
        await upstream.body?.cancel();
        dependencies.tokenProvider.invalidate(token);
        token = await abortable(dependencies.tokenProvider.getToken(), controller.signal);
        upstream = await send(token);
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel();
        throw new HttpError(502, "api_error", "Foundry 返回了重定向，请检查 FOUNDRY_ENDPOINT；代理不会跟随重定向。");
      }
      progress.responseReceived();
      fileLog?.responseReceived(upstream.headers.get("content-type"));
      await copyResponse(upstream, response, controller.signal, progress, fileLog);
    } catch (error) {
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
      if (timedOut) {
        progress.setResponseBytes(sendError(response, 504, "api_error", "请求超时，请检查网络或增大 REQUEST_TIMEOUT_MS。", requestId));
      } else if (error instanceof HttpError) {
        progress.setResponseBytes(sendError(response, error.status, error.type, error.message, requestId));
      } else if (error instanceof AzureAuthenticationError) {
        progress.setResponseBytes(sendError(response, 503, "api_error", error.message, requestId));
      } else {
        progress.setResponseBytes(sendError(response, 502, "api_error", "无法连接 Foundry，请检查网络、企业代理和受信任的 TLS 证书。", requestId));
      }
    } finally {
      const endedAt = Date.now();
      clearTimeout(timer);
      request.off("aborted", onDisconnect);
      response.off("close", onDisconnect);
      progress.finish(response.headersSent ? response.statusCode : undefined, response.destroyed && !response.writableFinished);
      await fileLog?.finish(endedAt);
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response);
  });
  server.requestTimeout = config.requestTimeoutMs;
  server.headersTimeout = Math.min(config.requestTimeoutMs, 60_000);
  return server;
}
