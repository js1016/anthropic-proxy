export type ApiKind = "anthropic" | "openai";

export interface ModelPreferences {
  maxContextWindowTokens: number;
  maxPromptTokens: number;
  maxOutputTokens: number;
  contextTier: "default" | "long_context";
  reasoningEffort: string;
  supportsImageInput: boolean;
}

// 按默认部署 claude-opus-5-5 与 gpt-6.3-astra 的模型规格设置。
export const modelPreferences: Record<ApiKind, ModelPreferences> = {
  anthropic: {
    maxContextWindowTokens: 1_000_000,
    maxPromptTokens: 1_000_000,
    maxOutputTokens: 64_000,
    contextTier: "long_context",
    reasoningEffort: "max",
    supportsImageInput: true,
  },
  // GPT-6.3 Astra 总窗口 1.05M，其中输入最多 922k、输出最多 128k。
  openai: {
    maxContextWindowTokens: 1_050_000,
    maxPromptTokens: 922_000,
    maxOutputTokens: 128_000,
    contextTier: "long_context",
    reasoningEffort: "max",
    supportsImageInput: true,
  },
};
