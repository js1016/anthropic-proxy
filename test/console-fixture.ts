import { Writable } from "node:stream";
import { ConsoleOutput } from "../src/console-output.js";

export class MemoryStream extends Writable {
  columns = 200;
  rows = 50;
  text = "";

  constructor(readonly isTTY: boolean) {
    super();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.text += chunk.toString("utf8");
    callback();
  }
}

export function createTestOutput(options: { tty?: boolean; now?: () => number; errorStream?: NodeJS.WritableStream; colors?: boolean } = {}) {
  const stream = new MemoryStream(options.tty ?? true);
  const frames: string[] = [];
  let tick: (() => void) | undefined;
  let interval = 0;
  let clears = 0;
  const renderer = Object.assign((text: string) => { frames.push(text); }, { clear: () => { clears++; } });
  const output = new ConsoleOutput({
    stream,
    errorStream: options.errorStream,
    now: options.now,
    colors: options.colors ?? false,
    renderer,
    schedule: (callback, intervalMs) => {
      tick = callback;
      interval = intervalMs;
      return () => { tick = undefined; };
    },
  });
  return {
    output,
    stream,
    frames,
    get interval() { return interval; },
    get refreshing() { return tick !== undefined; },
    get clears() { return clears; },
    tick() {
      if (!tick) {
        throw new Error("没有活动的终端刷新任务");
      }
      tick();
    },
  };
}
