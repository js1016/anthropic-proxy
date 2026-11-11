import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { getGlobalDispatcher } from "undici";
import { createUpstreamClient } from "../src/upstream-client.js";

test("独立连接池保留原生 fetch 的流式读取与取消，不修改全局网络配置", { timeout: 10_000 }, async (t) => {
  const original = getGlobalDispatcher();
  const client = createUpstreamClient();
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("event: ping\ndata: {}\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const controller = new AbortController();
  const response = await client.fetch(`http://127.0.0.1:${address.port}`, { signal: controller.signal });
  const reader = response.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: ping/);
  const pending = reader.read();
  controller.abort();
  await assert.rejects(pending);
  assert.equal(getGlobalDispatcher(), original);
});
