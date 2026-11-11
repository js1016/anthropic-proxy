import assert from "node:assert/strict";
import { access, readFile, readdir, rename } from "node:fs/promises";
import { basename } from "node:path";
import { test } from "node:test";
import { createFileLogger, type RequestLogData, type UpstreamErrorResponse } from "../src/file-logger.js";
import { createLogRoot } from "./file-log-fixture.js";

async function readLog(path: string): Promise<RequestLogData> {
  return JSON.parse(await readFile(path, "utf8")) as RequestLogData;
}

test("关闭日志时不创建 logs 或运行目录", async (t) => {
  const rootDirectory = await createLogRoot(t);
  assert.equal(await createFileLogger(false, { rootDirectory }), undefined);
  await assert.rejects(access(rootDirectory), { code: "ENOENT" });
});

test("接收请求立即创建有效快照，完成后补齐原始 JSON、毫秒时间和耗时", async (t) => {
  let now = new Date(2026, 10, 10, 15, 14, 3, 15).getTime();
  const logger = await createFileLogger(true, { rootDirectory: await createLogRoot(t), now: () => now });
  assert.ok(logger);
  assert.equal(basename(logger.directory), "20261110-15-14-03");
  const entry = logger.startRequest();
  assert.equal(basename(entry.path), "15-14-03-015.json");
  await entry.ready;
  assert.deepEqual(await readLog(entry.path), {
    request: "", response: null, timeTaken: 0, startTime: "2026-11-10 15:14:03.015", endTime: null,
  });
  const request = { messages: [{ role: "user", content: "原始客户端请求" }] };
  entry.appendRequest(Buffer.from(JSON.stringify(request, null, 2)));
  await entry.requestReceived();
  assert.deepEqual((await readLog(entry.path)).request, request);
  assert.equal((await readLog(entry.path)).endTime, null);
  const response = { content: [{ type: "text", text: "服务器原始回复" }] };
  entry.responseReceived("application/json; charset=utf-8");
  entry.appendResponse(Buffer.from(JSON.stringify(response)));
  now += 1000;
  await entry.finish();
  assert.deepEqual(await readLog(entry.path), {
    request, response, timeTaken: 1000, startTime: "2026-11-10 15:14:03.015", endTime: "2026-11-10 15:14:04.015",
  });
  assert.deepEqual(await readdir(logger.directory), ["15-14-03-015.json"]);
});

test("SSE 保留原始事件文本，正确合并跨块 UTF-8 字符，未收到响应时仍为 null", async (t) => {
  const logger = await createFileLogger(true, { rootDirectory: await createLogRoot(t) });
  assert.ok(logger);
  const entry = logger.startRequest();
  entry.appendRequest(Buffer.from('{"stream":true}'));
  await entry.requestReceived();
  const event = 'event: content_block_delta\ndata: {"text":"你好"}\n\n';
  const bytes = Buffer.from(event);
  const split = bytes.indexOf(Buffer.from("你好")) + 1;
  entry.responseReceived("text/event-stream");
  entry.appendResponse(bytes.subarray(0, split));
  entry.appendResponse(bytes.subarray(split));
  assert.equal((await readLog(entry.path)).response, null);
  await entry.finish();
  assert.equal((await readLog(entry.path)).response, event);

  const failed = logger.startRequest();
  failed.appendRequest(Buffer.from('{"messages":[]}'));
  await failed.finish();
  assert.equal((await readLog(failed.path)).response, null);
  assert.notEqual((await readLog(failed.path)).endTime, null);
});

test("同一秒启动和同一毫秒收到的多个请求都不会覆盖旧日志", async (t) => {
  const rootDirectory = await createLogRoot(t);
  const now = () => new Date(2026, 10, 10, 15, 14, 3, 15).getTime();
  const firstRun = await createFileLogger(true, { rootDirectory, now });
  const secondRun = await createFileLogger(true, { rootDirectory, now });
  assert.ok(firstRun && secondRun);
  assert.equal(basename(secondRun.directory), "20261110-15-14-03-2");
  const first = firstRun.startRequest();
  const second = firstRun.startRequest();
  first.appendRequest(Buffer.from('{"request":1}'));
  second.appendRequest(Buffer.from('{"request":2}'));
  await Promise.all([first.finish(), second.finish()]);
  assert.equal(basename(first.path), "15-14-03-015.json");
  assert.equal(basename(second.path), "15-14-03-015-2.json");
  assert.deepEqual((await readLog(first.path)).request, { request: 1 });
  assert.deepEqual((await readLog(second.path)).request, { request: 2 });
  await firstRun.flush();
});

test("写入失败不会抛给代理，只报告一次安全诊断", async (t) => {
  const errors: string[] = [];
  const logger = await createFileLogger(true, {
    rootDirectory: await createLogRoot(t),
    onError: (message) => { errors.push(message); },
  });
  assert.ok(logger);
  const entry = logger.startRequest();
  await entry.ready;
  await rename(logger.directory, `${logger.directory}-moved`);
  entry.appendRequest(Buffer.from('{"content":"private-body"}'));
  await entry.requestReceived();
  await entry.finish();
  await logger.flush();
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /写入失败.*ENOENT/);
  assert.doesNotMatch(errors[0]!, /private-body/);
});

test("重试前的上游 401 原因单独保留，最终成功 response 仍是原始正文", async (t) => {
  const logger = await createFileLogger(true, { rootDirectory: await createLogRoot(t) });
  assert.ok(logger);
  const entry = logger.startRequest();
  entry.responseReceived("application/json", { statusCode: 401, statusText: "Unauthorized", headers: { "request-id": "old-token" } });
  entry.appendResponse(Buffer.from('{"error":{"message":"token expired"}}'));
  entry.responseReceived("application/json", { statusCode: 200, statusText: "OK", headers: {} });
  entry.appendResponse(Buffer.from('{"content":[{"type":"text","text":"OK"}]}'));
  await entry.finish();
  const log = await readLog(entry.path);
  assert.deepEqual(log.response, { content: [{ type: "text", text: "OK" }] });
  const previous = log.upstreamErrors?.[0] as UpstreamErrorResponse;
  assert.equal(previous.statusCode, 401);
  assert.deepEqual(previous.body, { error: { message: "token expired" } });
  assert.equal(log.proxyError, undefined);
});
