export const upstreamIdleTimeoutMs = 10 * 60_000;

export type TimeoutScheduler = (callback: () => void, delayMs: number) => () => void;

export class UpstreamIdleTimeoutError extends Error {
  readonly code = "UPSTREAM_IDLE_TIMEOUT";

  constructor() {
    super("上游连续 10 分钟未返回新字节，已取消请求。");
    this.name = "UpstreamIdleTimeoutError";
  }
}

export function createIdleTimeout(onTimeout: () => void, schedule: TimeoutScheduler = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}): { reset(): void; dispose(): void } {
  let cancel: (() => void) | undefined;
  let stopped = false;
  return {
    reset() {
      if (stopped) {
        return;
      }
      cancel?.();
      cancel = schedule(() => {
        cancel = undefined;
        stopped = true;
        onTimeout();
      }, upstreamIdleTimeoutMs);
    },
    dispose() {
      stopped = true;
      cancel?.();
      cancel = undefined;
    },
  };
}
