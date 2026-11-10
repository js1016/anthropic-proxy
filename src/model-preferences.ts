export const modelPreferences = {
  maxContextWindowTokens: 1_000_000,
  maxPromptTokens: 1_000_000,
  maxOutputTokens: 64_000,
  contextTier: "long_context",
  reasoningEffort: "max",
  supportsImageInput: true,
} as const;
