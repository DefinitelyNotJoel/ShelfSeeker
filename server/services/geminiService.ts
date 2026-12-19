import { GoogleGenAI, type Schema } from "@google/genai";
import { GEMINI_CONFIG, type StageGenerationConfig } from "../config/geminiConfig";
import type { ScanDiagnosticsCollector } from "./diagnostics";

export class GeminiTruncationError extends Error {
  public readonly finishReason?: string;
  public readonly rawText?: string;

  constructor(message: string, finishReason?: string, rawText?: string) {
    super(message);
    this.name = "GeminiTruncationError";
    this.finishReason = finishReason;
    this.rawText = rawText;
  }
}

export interface StructuredGeminiRequest<T> {
  stageName: string;
  systemInstruction: string;
  promptText: string;
  imagePart?: {
    mimeType: string;
    base64Data: string;
  };
  responseSchema: Schema;
  stageConfig: StageGenerationConfig;
  validator: (parsedJson: unknown) => T;
  diagnostics?: ScanDiagnosticsCollector;
}

let sharedAiClient: GoogleGenAI | null = null;
let cachedApiKey: string | undefined;

export function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY environment variable is missing. Please configure it in Settings > Secrets."
    );
  }
  if (!sharedAiClient || cachedApiKey !== apiKey) {
    sharedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    cachedApiKey = apiKey;
  }
  return sharedAiClient;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isLikelyTruncatedJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  const firstChar = trimmed[0];
  const lastChar = trimmed[trimmed.length - 1];
  if (firstChar === "{" && lastChar !== "}") return true;
  if (firstChar === "[" && lastChar !== "]") return true;
  return false;
}

function stripMarkdownJsonFences(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("```")) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
  }
  return trimmed;
}

function isNonRetryableClientError(error: unknown): boolean {
  if (error instanceof GeminiTruncationError) {
    return false;
  }
  const msg =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (
    msg.includes("api_key_invalid") ||
    msg.includes("permission_denied") ||
    msg.includes("gemini_api_key environment variable is missing")
  ) {
    return true;
  }
  const status = (error as { status?: number })?.status;
  if (status === 401 || status === 403) {
    return true;
  }
  return false;
}

function isUnsupportedTemperatureError(error: unknown): boolean {
  const msg =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return msg.includes("temperature") && (msg.includes("not supported") || msg.includes("invalid"));
}

export async function generateStructuredJson<T>(
  request: StructuredGeminiRequest<T>
): Promise<T> {
  const ai = getGeminiClient();
  const {
    stageName,
    systemInstruction,
    promptText,
    imagePart,
    responseSchema,
    stageConfig,
    validator,
    diagnostics,
  } = request;

  let omitTemperature = false;
  let currentMaxOutputTokens = stageConfig.maxOutputTokens;
  let lastError: unknown;

  const totalAttempts = Math.max(1, stageConfig.maxRetries + 1);

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    try {
      const contents = imagePart
        ? [
            {
              inlineData: {
                mimeType: imagePart.mimeType,
                data: imagePart.base64Data,
              },
            },
            { text: promptText },
          ]
        : [{ text: promptText }];

      const config: Record<string, unknown> = {
        systemInstruction,
        responseMimeType: "application/json",
        responseSchema,
        maxOutputTokens: currentMaxOutputTokens,
      };

      if (!omitTemperature && typeof stageConfig.temperature === "number") {
        config.temperature = stageConfig.temperature;
      }

      const response = await ai.models.generateContent({
        model: GEMINI_CONFIG.model,
        contents,
        config,
      });

      diagnostics?.recordGeminiRequest(response.usageMetadata);

      const candidate = response.candidates?.[0];
      const finishReason = candidate?.finishReason
        ? String(candidate.finishReason)
        : undefined;

      if (
        finishReason === "MAX_TOKENS" ||
        finishReason === "FINISH_REASON_MAX_TOKENS"
      ) {
        diagnostics?.recordTruncationEvent();
        // Expand output token cap if headroom exists before retrying
        currentMaxOutputTokens = Math.min(32768, Math.round(currentMaxOutputTokens * 1.5));
        throw new GeminiTruncationError(
          `Gemini output reached token limit during ${stageName} (finishReason=${finishReason}).`,
          finishReason,
          response.text
        );
      }

      if (
        finishReason &&
        finishReason !== "STOP" &&
        finishReason !== "FINISH_REASON_STOP"
      ) {
        throw new Error(
          `Gemini stopped unexpectedly during ${stageName} with finishReason=${finishReason}.`
        );
      }

      const rawText = response.text;
      if (!rawText || !rawText.trim()) {
        throw new Error(`Gemini returned an empty response during ${stageName}.`);
      }

      const cleanedText = stripMarkdownJsonFences(rawText);

      if (isLikelyTruncatedJson(cleanedText)) {
        diagnostics?.recordTruncationEvent();
        currentMaxOutputTokens = Math.min(32768, Math.round(currentMaxOutputTokens * 1.5));
        throw new GeminiTruncationError(
          `Gemini returned incomplete JSON structure during ${stageName}.`,
          finishReason,
          cleanedText
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(cleanedText);
      } catch (parseErr) {
        diagnostics?.recordTruncationEvent();
        throw new GeminiTruncationError(
          `Malformed JSON returned during ${stageName}: ${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          }`,
          finishReason,
          cleanedText
        );
      }

      return validator(parsed);
    } catch (error) {
      lastError = error;

      if (
        !omitTemperature &&
        isUnsupportedTemperatureError(error) &&
        attempt < totalAttempts
      ) {
        omitTemperature = true;
        diagnostics?.recordRetryEvent();
        continue;
      }

      if (isNonRetryableClientError(error) || attempt >= totalAttempts) {
        break;
      }

      diagnostics?.recordRetryEvent();
      const baseDelay =
        stageConfig.initialRetryDelayMs * Math.pow(2, attempt - 1);
      const jitter = Math.floor(Math.random() * 200);
      const delayMs = Math.min(stageConfig.maxRetryDelayMs, baseDelay + jitter);
      await sleep(delayMs);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Gemini ${stageName} failed after ${totalAttempts} attempts.`);
}
