import { createLogUpdate } from "log-update";
import { styleText } from "node:util";
import { formatTimestamp } from "./date-time.js";
import { modelPreferences } from "./model-preferences.js";

type OutputStream = NodeJS.WritableStream & { isTTY?: boolean };
type LiveRenderer = ((text: string) => void) & { clear(): void };

interface Options {
  stream?: OutputStream;
  errorStream?: NodeJS.WritableStream;
  now?: () => number;
  renderer?: LiveRenderer;
  schedule?: (callback: () => void, intervalMs: number) => () => void;
  colors?: boolean;
}

interface StartupInfo {
  localUrl: string;
  model: string;
  upstream: string;
  logDirectory?: string;
  copilot?: { configPath: string; command: string };
}

interface RequestState {
  started: number;
  changed: number;
  sent?: number;
  stage: "received" | "waiting" | "response";
  requestBytes: number;
  responseBytes: number;
  requestEffort: string;
  failureReason?: string;
}

const effortValues = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const loadingFrames = ["|", "/", "-", "\\"];

function formatEffort(value: unknown): string {
  if (value === undefined) {
    return "未指定";
  }
  if (value === null) {
    return "null";
  }
  return typeof value === "string" && effortValues.has(value) ? value : "无效值";
}

function size(bytes: number): string {
  return `${(bytes / 1024).toFixed(2)}k`;
}

function elapsed(state: RequestState, now: number): string {
  return `${(Math.max(0, now - state.started) / 1000).toFixed(1)}s`;
}

function requestDetails(state: RequestState, finished = false): string {
  const effort = finished && state.requestEffort === "待解析" ? "未解析" : state.requestEffort;
  return `${size(state.requestBytes)} | ${effort} effort`;
}

function currentLine(state: RequestState, now: number): string {
  const phaseStarted = state.stage === "response" ? state.changed : state.sent ?? state.started;
  const loading = loadingFrames[Math.floor(Math.max(0, now - phaseStarted) / 100) % loadingFrames.length];
  const duration = elapsed(state, now);
  if (state.stage === "received") {
    return `${formatTimestamp(state.started)} - ${loading} 收到本地客户端请求：${requestDetails(state)}，已用：${duration}，准备转发至 Foundry。`;
  }
  if (state.stage === "waiting") {
    return `${formatTimestamp(state.started)} - ${loading} 已转发请求：${requestDetails(state)}，已用：${duration}，等待 Foundry 响应。`;
  }
  return `${formatTimestamp(state.changed)} - ${loading} Foundry服务器响应：${size(state.responseBytes)} | ${duration}，流式转发至客户端。`;
}

export class ConsoleOutput {
  private readonly stream: OutputStream;
  private readonly errorStream: NodeJS.WritableStream;
  private readonly renderer: LiveRenderer;
  private readonly now: () => number;
  private readonly schedule: NonNullable<Options["schedule"]>;
  private readonly colors: boolean;
  private readonly active = new Map<symbol, RequestState>();
  private cancelRefresh?: () => void;

  constructor(options: Options = {}) {
    this.stream = options.stream ?? process.stdout;
    this.errorStream = options.errorStream ?? process.stderr;
    this.now = options.now ?? Date.now;
    this.colors = options.colors ?? (process.env.NO_COLOR === undefined && process.env.NODE_DISABLE_COLORS !== "1");
    this.renderer = options.renderer ?? createLogUpdate(this.stream, { showCursor: true });
    this.schedule = options.schedule ?? ((callback, intervalMs) => {
      const timer = setInterval(callback, intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    });
  }

  readonly log = (message: string): void => {
    const color = message.includes("失败") ? "red" : message.includes("成功") ? "green" : message.includes("重试") || message.includes("需要") ? "yellow" : "cyan";
    this.writePermanent(this.formatLine(message, color, this.stream), this.stream);
  };

  readonly error = (message: string): void => {
    this.writePermanent(this.formatLine(message, "red", this.errorStream), this.errorStream);
  };

  startup(info: StartupInfo): void {
    const border = this.paint("cyan", "────────────────────────────────────────────────────────────", this.stream);
    const row = (label: string, value: string) => `  ${this.paint("dim", label, this.stream)}  ${value}`;
    this.writePermanent([
      "",
      border,
      `  ${this.paint(["bold", "cyan"], "Anthropic Proxy", this.stream)}  |  Microsoft Foundry`,
      border,
      row("本地地址", info.localUrl),
      row("Provider", "Anthropic"),
      row("模型部署", info.model),
      row("App 配置", `Prompt=${modelPreferences.maxPromptTokens} · Output=${modelPreferences.maxOutputTokens} · Effort=${modelPreferences.reasoningEffort}（会话选择） · Image=${modelPreferences.supportsImageInput ? "On" : "Off"}`),
      row("上游地址", info.upstream),
      row("本地密钥", "使用 .env 中的 LOCAL_API_KEY"),
      row("文件日志", info.logDirectory
        ? this.paint("yellow", `已开启 · ${info.logDirectory}`, this.stream)
        : this.paint("dim", "未开启 · npm run dev -- --log", this.stream)),
      ...(info.copilot ? [
        row("CLI 配置", info.copilot.configPath),
        row("CLI 启动", this.paint("green", info.copilot.command, this.stream)),
      ] : []),
      border,
      `  ${this.paint("dim", "按 Ctrl+C 停止服务", this.stream)}`,
      "",
    ].join("\n"), this.stream);
  }

  private paint(format: Parameters<typeof styleText>[0], text: string, stream: NodeJS.WritableStream): string {
    return this.colors && (stream as OutputStream).isTTY
      ? styleText(format, text, { validateStream: false })
      : text;
  }

  private formatLine(message: string, color: Parameters<typeof styleText>[0], stream: NodeJS.WritableStream, dimTimestamp = true): string {
    const line = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} - /.test(message)
      ? message
      : `${formatTimestamp(this.now())} - ${message}`;
    return dimTimestamp
      ? this.paint("dim", line.slice(0, 22), stream) + this.paint(color, line.slice(22), stream)
      : this.paint(color, line, stream);
  }

  private writePermanent(message: string, stream: NodeJS.WritableStream): void {
    // 常驻日志先清理动态区域，写入后再恢复，避免令牌续期日志破坏请求状态行。
    if (this.stream.isTTY) {
      this.renderer.clear();
    }
    stream.write(`${message}\n`);
    this.render();
  }

  startRequest(requestBytes = 0, bodyPending = false): RequestProgress {
    const key = Symbol();
    const now = this.now();
    const state: RequestState = {
      started: now,
      changed: now,
      stage: "received",
      requestBytes,
      responseBytes: 0,
      requestEffort: bodyPending ? "待解析" : "未指定",
    };
    this.active.set(key, state);
    this.render();
    if (this.stream.isTTY && !this.cancelRefresh) {
      this.cancelRefresh = this.schedule(() => this.render(), 100);
    }

    return new RequestProgress(state, this.now, () => this.render(), (status, aborted) => {
      if (!this.active.delete(key)) {
        return;
      }
      if (this.active.size === 0) {
        this.cancelRefresh?.();
        this.cancelRefresh = undefined;
      }
      const result = aborted
        ? `消息代理已中断${status === undefined ? "" : `（HTTP ${status}）`}`
        : status === 200 && !state.failureReason
          ? state.sent === undefined ? "成功完成本地请求" : "成功完成消息代理"
          : `消息代理失败（HTTP ${status ?? "未知"}）`;
      const finishedAt = this.now();
      const message = `${formatTimestamp(finishedAt)} - ${result}，请求：${requestDetails(state, true)}，响应：${size(state.responseBytes)} | ${elapsed(state, finishedAt)}${state.failureReason ? `，原因：${state.failureReason}` : ""}`;
      this.writePermanent(this.formatLine(message, result.startsWith("成功") ? "green" : "red", this.stream, false), this.stream);
    });
  }

  dispose(): void {
    this.cancelRefresh?.();
    this.cancelRefresh = undefined;
    if (this.stream.isTTY) {
      this.renderer.clear();
    }
    this.active.clear();
  }

  private render(): void {
    if (this.stream.isTTY && this.active.size > 0) {
      const now = this.now();
      this.renderer([...this.active.values()].map((state) =>
        this.formatLine(currentLine(state, now), "blueBright", this.stream, false),
      ).join("\n"));
    }
  }
}

export class RequestProgress {
  constructor(
    private readonly state: RequestState,
    private readonly now: () => number,
    private readonly render: () => void,
    readonly finish: (status: number | undefined, aborted: boolean) => void,
  ) {}

  setRequestBytes(bytes: number): void {
    this.state.requestBytes = bytes;
  }

  received(effort?: unknown): void {
    this.state.requestEffort = formatEffort(effort);
    this.render();
  }

  fail(reason: string): void {
    this.state.failureReason = reason;
  }

  forwarded(): void {
    this.state.sent ??= this.now();
    this.state.stage = "waiting";
    this.render();
  }

  responseReceived(): void {
    this.state.changed = this.now();
    this.state.stage = "response";
    this.render();
  }

  setResponseBytes(bytes: number): void {
    this.state.responseBytes = bytes;
  }

  addResponseBytes(bytes: number): void {
    const firstChunk = this.state.responseBytes === 0;
    this.state.responseBytes += bytes;
    if (firstChunk) {
      this.render();
    }
  }
}

export const consoleOutput = new ConsoleOutput();
