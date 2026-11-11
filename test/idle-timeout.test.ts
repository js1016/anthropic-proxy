import assert from "node:assert/strict";
import { test } from "node:test";
import { createIdleTimeout } from "../src/idle-timeout.js";
import { createTestTimeouts } from "./timeout-fixture.js";

test("持续有数据时重置固定十分钟计时，而不是按总时长中断", () => {
  const clock = createTestTimeouts();
  let expirations = 0;
  const idle = createIdleTimeout(() => { expirations++; }, clock.schedule);
  idle.reset();
  for (let index = 0; index < 3; index++) {
    clock.advance(9 * 60_000);
    assert.equal(expirations, 0);
    idle.reset();
  }
  clock.advance(599_999);
  assert.equal(expirations, 0);
  clock.advance(1);
  assert.equal(expirations, 1);
  idle.reset();
  clock.advance(600_000);
  assert.equal(expirations, 1);
});

test("请求结束后取消空闲任务，不触发延迟错误或重新创建定时器", () => {
  const clock = createTestTimeouts();
  const idle = createIdleTimeout(() => { throw new Error("请求完成后不应超时"); }, clock.schedule);
  idle.reset();
  assert.equal(clock.pending, 1);
  idle.dispose();
  idle.reset();
  assert.equal(clock.pending, 0);
  clock.advance(1_200_000);
});
