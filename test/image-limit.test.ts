import assert from "node:assert/strict";
import { test } from "node:test";
import { omitOldestImages, omittedImageText } from "../src/image-limit.js";

const image = (id: number) => ({ type: "input_image", image_url: `data:image/png;base64,${id}`, detail: "original" });

// 模拟 Codex：第一张图来自用户消息，其余来自浏览器工具输出。
function conversation(count: number): Record<string, unknown> {
  const input: unknown[] = [{ type: "message", role: "user", content: [{ type: "input_text", text: "start" }, image(0)] }];
  for (let id = 1; id < count; id++) {
    input.push({ type: "custom_tool_call", call_id: `call-${id}`, name: "browser", input: "{}" });
    input.push({ type: "custom_tool_call_output", call_id: `call-${id}`, output: [{ type: "input_text", text: `step ${id}` }, image(id)] });
  }
  input.push({ type: "function_call_output", call_id: "call-text", output: "plain text" });
  return { model: "gpt-6.3-astra", input };
}

function remainingImages(body: Record<string, unknown>): string[] {
  return JSON.stringify(body).match(/base64,\d+/g) ?? [];
}

test("未超过上限时不修改请求；没有 input 数组时直接跳过", () => {
  const body = conversation(50);
  const original = structuredClone(body);
  assert.equal(omitOldestImages(body, 50), 0);
  assert.deepEqual(body, original);
  assert.equal(omitOldestImages({ input: "只有文本" }, 50), 0);
  assert.equal(omitOldestImages({}, 50), 0);
});

test("超过上限时把最早的一批图片替换为文本占位，其余内容保持不变", () => {
  const body = conversation(51);
  assert.equal(omitOldestImages(body, 50), 25);
  const images = remainingImages(body);
  assert.equal(images.length, 26);
  assert.equal(images[0], "base64,25");
  assert.equal(images.at(-1), "base64,50");
  const input = body.input as { content?: unknown[]; output?: unknown }[];
  const placeholder = { type: "input_text", text: omittedImageText(50) };
  assert.deepEqual(input[0]!.content, [{ type: "input_text", text: "start" }, placeholder]);
  assert.deepEqual(input[2]!.output, [{ type: "input_text", text: "step 1" }, placeholder]);
  assert.equal(input.at(-1)!.output, "plain text");
});

test("按批次省略：同一批次内省略范围不变，保证请求前缀稳定以命中 prompt cache", () => {
  const prefixes = new Set<string>();
  for (let count = 51; count <= 75; count++) {
    const body = conversation(count);
    assert.equal(omitOldestImages(body, 50), 25);
    // 前 25 张图片所在的条目（用户消息 + 24 组工具调用）在整个批次内完全一致。
    prefixes.add(JSON.stringify((body.input as unknown[]).slice(0, 1 + 24 * 2)));
  }
  assert.equal(prefixes.size, 1);
  for (let count = 76; count <= 120; count++) {
    const body = conversation(count);
    const omitted = omitOldestImages(body, 50);
    assert.equal(omitted, Math.ceil((count - 50) / 25) * 25);
    const kept = remainingImages(body).length;
    assert.ok(kept > 25 && kept <= 50, `${count} 张图片保留了 ${kept} 张`);
  }
});

test("很小的上限也不会省略全部图片", () => {
  for (const maxImages of [1, 2, 3]) {
    for (let count = maxImages + 1; count <= 10; count++) {
      const body = conversation(count);
      omitOldestImages(body, maxImages);
      const kept = remainingImages(body).length;
      assert.ok(kept >= 1 && kept <= maxImages, `上限 ${maxImages}、${count} 张图片时保留了 ${kept} 张`);
    }
  }
});
