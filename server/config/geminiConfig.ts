export interface StageGenerationConfig {
  temperature: number;
  maxOutputTokens: number;
  maxRetries: number;
  initialRetryDelayMs: number;
  maxRetryDelayMs: number;
}

export interface GeminiPipelineConfig {
  model: string;
  identification: StageGenerationConfig;
  recommendation: StageGenerationConfig & {
    batchSize: number;
    batchConcurrency: number;
    minBatchSizeOnRetry: number;
  };
}

export const GEMINI_CONFIG: GeminiPipelineConfig = {
  // Retain the application's configured Gemini model while allowing env override.
  model: process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash",

  identification: {
    temperature: 0.1,
    maxOutputTokens: 16384,
    maxRetries: 3,
    initialRetryDelayMs: 600,
    maxRetryDelayMs: 4000,
  },

  recommendation: {
    temperature: 0.25,
    maxOutputTokens: 12288,
    batchSize: 24,
    batchConcurrency: 3,
    minBatchSizeOnRetry: 8,
    maxRetries: 3,
    initialRetryDelayMs: 600,
    maxRetryDelayMs: 4000,
  },
};
