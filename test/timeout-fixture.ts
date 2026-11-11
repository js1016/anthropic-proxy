import type { TimeoutScheduler } from "../src/idle-timeout.js";

export function createTestTimeouts() {
  let now = 0;
  const pending = new Set<{ at: number; callback: () => void }>();
  const schedule: TimeoutScheduler = (callback, delayMs) => {
    const timer = { at: now + delayMs, callback };
    pending.add(timer);
    return () => { pending.delete(timer); };
  };
  return {
    schedule,
    get pending() { return pending.size; },
    advance(milliseconds: number) {
      const target = now + milliseconds;
      for (;;) {
        const next = [...pending].filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!next) {
          break;
        }
        now = next.at;
        pending.delete(next);
        next.callback();
      }
      now = target;
    },
  };
}
