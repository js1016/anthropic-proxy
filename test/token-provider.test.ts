import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { AzureAuthenticationError, CachedTokenProvider, type AccessToken, type Credential } from "../src/token-provider.js";

function setup(t: TestContext, credential: Credential) {
  const clock = { now: 1_000_000 };
  const logs: string[] = [];
  const tasks: { at: number; callback: () => void; cancelled: boolean }[] = [];
  const initial = { token: "fake-initial-token", expiresOnTimestamp: clock.now + 3_600_000 };
  const provider = new CachedTokenProvider(credential, initial, {
    now: () => clock.now,
    log: (message) => { logs.push(message); },
    schedule: (callback, delay) => {
      const task = { at: clock.now + delay, callback, cancelled: false };
      tasks.push(task);
      return () => { task.cancelled = true; };
    },
  });
  t.after(() => provider.dispose());
  const nextTask = () => {
    const task = tasks.find((entry) => !entry.cancelled);
    assert.ok(task, "应存在待执行的续期任务");
    return task;
  };
  const fireNext = async () => {
    const task = nextTask();
    clock.now = task.at;
    task.cancelled = true;
    task.callback();
    await setImmediate();
  };
  return { provider, clock, logs, tasks, initial, nextTask, fireNext };
}

test("没有任何 HTTP 请求时也在到期前五分钟主动续期，并安排下一轮", async (t) => {
  let calls = 0;
  const state = setup(t, {
    getToken: async () => {
      calls++;
      return { token: "fake-renewed-token", expiresOnTimestamp: state.clock.now + 3_600_000 };
    },
  });
  assert.equal(await state.provider.getToken(), "fake-initial-token");
  assert.equal(calls, 0);
  assert.equal(state.nextTask().at, state.initial.expiresOnTimestamp - 300_000);
  await state.fireNext();
  assert.equal(calls, 1);
  assert.equal(await state.provider.getToken(), "fake-renewed-token");
  assert.equal(state.nextTask().at, state.clock.now + 3_600_000 - 300_000);
  assert.ok(state.logs.some((message) => message.includes("续期成功")));
  assert.ok(state.logs.every((message) => !message.includes("fake-renewed-token")));
});

test("401 后的并发获取共用一次刷新，较早的 401 不会删除新令牌", async (t) => {
  let calls = 0;
  let complete!: (token: AccessToken) => void;
  const state = setup(t, {
    getToken: async () => {
      calls++;
      return new Promise<AccessToken>((resolve) => { complete = resolve; });
    },
  });
  state.provider.invalidate("fake-initial-token");
  const first = state.provider.getToken();
  const second = state.provider.getToken();
  complete({ token: "fake-new-token", expiresOnTimestamp: state.clock.now + 3_600_000 });
  assert.deepEqual(await Promise.all([first, second]), ["fake-new-token", "fake-new-token"]);
  state.provider.invalidate("fake-initial-token");
  assert.equal(await state.provider.getToken(), "fake-new-token");
  assert.equal(calls, 1);
});

test("网络失败自动退避重试，旧令牌过期后拒绝发送，恢复网络后可自动续期", async (t) => {
  let available = false;
  const state = setup(t, {
    getToken: async () => {
      if (!available) {
        throw new Error("private-network-diagnostic");
      }
      return { token: "fake-recovered-token", expiresOnTimestamp: state.clock.now + 3_600_000 };
    },
  });
  await state.fireNext();
  assert.equal(state.nextTask().at - state.clock.now, 15_000);
  assert.equal(await state.provider.getToken(), "fake-initial-token");
  state.clock.now = state.initial.expiresOnTimestamp + 1;
  await assert.rejects(state.provider.getToken(), AzureAuthenticationError);
  assert.ok(state.logs.every((message) => !message.includes("private-network-diagnostic")));
  available = true;
  await state.fireNext();
  assert.equal(await state.provider.getToken(), "fake-recovered-token");
});

test("要求交互登录时停止定时重试，并且不会在过期后继续使用旧令牌", async (t) => {
  let calls = 0;
  const state = setup(t, {
    getToken: async () => {
      calls++;
      throw new Error("AADSTS700082 private-refresh-token");
    },
  });
  await state.fireNext();
  assert.ok(state.tasks.every((task) => task.cancelled));
  state.clock.now = state.initial.expiresOnTimestamp + 1;
  await assert.rejects(state.provider.getToken(), (error: unknown) => {
    assert.ok(error instanceof AzureAuthenticationError);
    assert.equal(error.requiresLogin, true);
    assert.match(error.message, /AADSTS700082/);
    assert.doesNotMatch(error.message, /private-refresh-token/);
    return true;
  });
  assert.equal(calls, 1);
  assert.ok(state.logs.some((message) => message.includes("停止自动重试")));
});

test("停止后取消定时任务，正在进行的刷新也不能重新安排任务", async (t) => {
  let complete!: (token: AccessToken) => void;
  const state = setup(t, { getToken: async () => new Promise<AccessToken>((resolve) => { complete = resolve; }) });
  state.provider.invalidate("fake-initial-token");
  const pending = state.provider.getToken();
  state.provider.dispose();
  complete({ token: "fake-late-token", expiresOnTimestamp: state.clock.now + 3_600_000 });
  await assert.rejects(pending, AzureAuthenticationError);
  assert.ok(state.tasks.every((task) => task.cancelled));
  await assert.rejects(state.provider.getToken(), /已停止/);
});

test("不接受空令牌和已过期的初始令牌", () => {
  for (const token of [{ token: "", expiresOnTimestamp: 2_000_000 }, { token: "expired", expiresOnTimestamp: 1_000_000 }]) {
    assert.throws(() => new CachedTokenProvider({ getToken: async () => null }, token, {
      now: () => 1_000_000,
      log: () => {},
    }), AzureAuthenticationError);
  }
});
