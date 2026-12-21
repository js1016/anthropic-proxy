import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { formatTimestamp } from "./date-time.js";
import type { ProxyErrorRecord } from "./error-diagnostics.js";

interface Options {
  rootDirectory?: string;
  startedAt?: number;
  now?: () => number;
  onError?: (message: string) => void;
}

export interface RequestLogData {
  request: unknown;
  response: unknown;
  timeTaken: number;
  startTime: string;
  endTime: string | null;
  // 代理对转发内容所做的调整；request 字段始终保存客户端发来的原始请求。
  notes?: string[];
  proxyError?: ProxyErrorRecord;
  upstreamErrors?: UpstreamErrorResponse[];
}

export interface UpstreamResponseInfo {
  statusCode: number;
  statusText: string;
  headers: Record<string, string>;
}

export interface UpstreamErrorResponse extends UpstreamResponseInfo {
  body: unknown;
}

function decodeBody(chunks: Buffer[], json: boolean): unknown {
  const text = Buffer.concat(chunks).toString("utf8");
  if (json && text) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // 不完整或无效的 JSON 保留原文，便于排查上传中断等问题。
    }
  }
  return text;
}

async function replaceSnapshot(temporary: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, destination);
      return;
    } catch (error) {
      // Windows 上读取日志或编辑器扫描时，文件句柄可能短暂阻止替换。
      if (attempt === 4 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
      await delay(10 * 2 ** attempt);
    }
  }
}

export async function createFileLogger(enabled: boolean, options: Options = {}): Promise<FileLogger | undefined> {
  if (!enabled) {
    return undefined;
  }
  const now = options.now ?? Date.now;
  const root = options.rootDirectory ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "logs");
  const stamp = formatTimestamp(options.startedAt ?? now());
  const name = `${stamp.slice(0, 10).replaceAll("-", "")}-${stamp.slice(11).replaceAll(":", "-")}`;
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (let suffix = 1; ; suffix++) {
      const directory = join(root, suffix === 1 ? name : `${name}-${suffix}`);
      try {
        await mkdir(directory, { mode: 0o700 });
        return new FileLogger(directory, now, options.onError ?? console.error);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
    }
  } catch {
    throw new Error("无法创建 logs 运行目录，请检查代码目录的写入权限。");
  }
}

export class FileLogger {
  private readonly names = new Map<string, number>();
  private readonly pending = new Set<Promise<void>>();

  constructor(
    readonly directory: string,
    private readonly now: () => number,
    private readonly onError: (message: string) => void,
  ) {}

  startRequest(startedAt = this.now()): RequestFileLog {
    const name = formatTimestamp(startedAt, true).slice(11).replaceAll(":", "-").replace(".", "-");
    const count = (this.names.get(name) ?? 0) + 1;
    this.names.set(name, count);
    const file = join(this.directory, `${name}${count === 1 ? "" : `-${count}`}.json`);
    return new RequestFileLog(file, startedAt, this.now, this.onError, (operation) => {
      this.pending.add(operation);
      void operation.then(() => this.pending.delete(operation));
    });
  }

  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }
}

export class RequestFileLog {
  private readonly data: RequestLogData;
  private requestChunks: Buffer[] = [];
  private responseChunks: Buffer[] = [];
  private requestCaptured = false;
  private responseIsJson = false;
  private responseInfo?: UpstreamResponseInfo;
  private finished = false;
  private failed = false;
  private queue = Promise.resolve();
  readonly ready: Promise<void>;

  constructor(
    readonly path: string,
    private readonly startedAt: number,
    private readonly now: () => number,
    private readonly onError: (message: string) => void,
    private readonly track: (operation: Promise<void>) => void,
  ) {
    this.data = { request: "", response: null, timeTaken: 0, startTime: formatTimestamp(startedAt, true), endTime: null };
    this.ready = this.save();
  }

  appendRequest(chunk: Buffer): void {
    this.requestChunks.push(chunk);
  }

  requestReceived(): Promise<void> {
    if (!this.requestCaptured) {
      this.data.request = decodeBody(this.requestChunks, true);
      this.requestChunks = [];
      this.requestCaptured = true;
    }
    return this.save();
  }

  responseReceived(contentType: string | null, info?: UpstreamResponseInfo): void {
    if (this.responseInfo && this.responseInfo.statusCode !== 200) {
      this.data.upstreamErrors ??= [];
      this.data.upstreamErrors.push(this.makeResponse() as UpstreamErrorResponse);
    }
    this.responseChunks = [];
    this.responseInfo = info;
    this.responseIsJson = /^application\/(?:[\w.-]+\+)?json\b/i.test(contentType ?? "");
    this.data.response = this.makeResponse();
    if (info && info.statusCode !== 200) {
      void this.save();
    }
  }

  note(message: string): void {
    (this.data.notes ??= []).push(message);
  }

  recordProxyError(error: ProxyErrorRecord): void {
    this.data.proxyError = error;
    void this.save();
  }

  appendResponse(chunk: Buffer): void {
    this.responseChunks.push(chunk);
  }

  finish(endedAt = this.now()): Promise<void> {
    if (this.finished) {
      return this.queue;
    }
    this.finished = true;
    if (!this.requestCaptured) {
      void this.requestReceived();
    }
    this.data.response = this.makeResponse();
    this.responseChunks = [];
    this.data.timeTaken = Math.max(0, endedAt - this.startedAt);
    this.data.endTime = formatTimestamp(endedAt, true);
    return this.save();
  }

  private makeResponse(): unknown {
    const body = this.responseChunks.length > 0 ? decodeBody(this.responseChunks, this.responseIsJson) : null;
    return this.responseInfo && this.responseInfo.statusCode !== 200 ? { ...this.responseInfo, body } : body;
  }

  private save(): Promise<void> {
    if (this.failed) {
      return this.queue;
    }
    // 排队前生成快照，防止后续响应修改尚未落盘的“处理中”记录。
    let content: string;
    try {
      content = `${JSON.stringify(this.data, null, 2)}\n`;
    } catch (error) {
      this.reportFailure(error);
      return this.queue;
    }
    this.queue = this.queue.then(async () => {
      if (this.failed) {
        return;
      }
      const temporary = `${this.path}.tmp`;
      try {
        await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
        await replaceSnapshot(temporary, this.path);
      } catch (error) {
        this.reportFailure(error);
        await unlink(temporary).catch(() => {});
      }
    });
    this.track(this.queue);
    return this.queue;
  }

  private reportFailure(error: unknown): void {
    this.failed = true;
    const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
    this.onError(`[文件日志] 写入失败（${code}）：${basename(this.path)}；本次日志可能不完整，消息转发继续运行。`);
  }
}
