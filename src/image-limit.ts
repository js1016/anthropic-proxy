// Azure OpenAI 单次请求（含历史记录）最多接受 50 张图片，超出时整次请求返回 400。
// Codex 会把浏览器和 computer use 的截图都留在历史里，并在每轮完整重发，长任务必然超限。

/** 被省略图片的占位文本。内容保持固定，后续多轮请求的前缀才一致，才能继续命中 prompt cache。 */
export function omittedImageText(maxImages: number): string {
  return `[Image omitted by the local proxy: Azure OpenAI accepts at most ${maxImages} images per request, so this older image was removed.]`;
}

/**
 * 图片超过上限时，把最早的图片替换为文本占位，返回省略的数量。
 * 每次按 ceil(maxImages / 2) 张为一批省略，而不是每轮只删最早的一张：
 * 连续多轮请求的省略范围保持不变，只有跨过批次边界时才会改变前缀并重新写入缓存。
 */
export function omitOldestImages(body: Record<string, unknown>, maxImages: number): number {
  const images: { parts: unknown[]; index: number }[] = [];
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    // message 的 content，以及 function_call_output / custom_tool_call_output 的 output 都可能是内容数组。
    const { content, output } = item as Record<string, unknown>;
    for (const parts of [content, output]) {
      if (!Array.isArray(parts)) {
        continue;
      }
      parts.forEach((part, index) => {
        if (typeof part === "object" && part !== null && (part as Record<string, unknown>).type === "input_image") {
          images.push({ parts, index });
        }
      });
    }
  }
  if (images.length <= maxImages) {
    return 0;
  }
  const batch = Math.ceil(maxImages / 2);
  const omitted = Math.ceil((images.length - maxImages) / batch) * batch;
  const text = omittedImageText(maxImages);
  for (const { parts, index } of images.slice(0, omitted)) {
    parts[index] = { type: "input_text", text };
  }
  return omitted;
}
