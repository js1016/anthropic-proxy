import { Agent } from "undici";
import { upstreamIdleTimeoutMs } from "./idle-timeout.js";

export function createUpstreamClient(): { fetch: typeof globalThis.fetch; close(): Promise<void> } {
  // 连接、等响应头和读 body 不能被底层默认的较短超时提前中断。
  const dispatcher = new Agent({
    connect: { timeout: upstreamIdleTimeoutMs },
    headersTimeout: 0,
    bodyTimeout: 0,
  });
  return {
    fetch(input, init) {
      // Node 内置 fetch 和独立 Undici 的类型版本不同，但使用相同的 dispatcher 协议。
      const options = { ...init, dispatcher } as unknown as RequestInit;
      return globalThis.fetch(input, options);
    },
    close: () => dispatcher.close(),
  };
}
