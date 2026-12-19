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
  verification: StageGenerationConfig;
  recommendation: StageGenerationConfig & {
    batchSize: number;
    minBatchSizeOnRetry: number;
  };
}

export const GEMINI_CONFIG: GeminiPipelineConfig = {
  // Retain the application's existing Gemini model by default while allowing env override.
  model: process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash",

  identification: {
    temperature: 0.1,
    maxOutputTokens: 16384,
    maxRetries: 3,
    initialRetryDelayMs: 700,
    maxRetryDelayMs: 5000,
  },

  verification: {
    temperature: 0.1,
    maxOutputTokens: 12288,
    maxRetries: 2,
    initialRetryDelayMs: 700,
    maxRetryDelayMs: 4500,
  },

  recommendation: {
    temperature: 0.25,
    maxOutputTokens: 12288,
    batchSize: 18,
    minBatchSizeOnRetry: 6,
    maxRetries: 3,
    initialRetryDelayMs: 700,
    maxRetryDelayMs: 5000,
  },
};
