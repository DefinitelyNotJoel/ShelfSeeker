import crypto from "crypto";
import { SCANNER_CONFIG } from "../config/scannerConfig";

export interface TokenUsageMetrics {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ScanDiagnosticsSummary {
  scanId: string;
  imageDimensions: { width: number; height: number } | null;
  detectedCount: number;
  duplicatesReconciled: number;
  uncertainCount: number;
  finalBookCount: number;
  recommendationsGenerated: number;
  recommendationsFailedOrIncomplete: number;
  stageDurationsMs: {
    detection: number;
    matching: number;
    recommendations: number;
    total: number;
  };
  totalGeminiRequests: number;
  tokenUsage: TokenUsageMetrics;
  truncationEvents: number;
  retryEvents: number;
  partialRecommendations: boolean;
}

export interface GoodreadsSyncDiagnosticsSummary {
  syncId: string;
  pagesRetrieved: number;
  booksImported: number;
  duplicatesRemoved: number;
  completeness: "complete" | "partial" | "empty" | "failed";
  durationMs: number;
}

export class ScanDiagnosticsCollector {
  public readonly scanId: string;
  private readonly startedAtMs: number;
  private imageDimensions: { width: number; height: number } | null = null;
  private detectedCount = 0;
  private duplicatesReconciled = 0;
  private uncertainCount = 0;
  private finalBookCount = 0;
  private recommendationsGenerated = 0;
  private recommendationsFailedOrIncomplete = 0;
  private stageDurationsMs = {
    detection: 0,
    matching: 0,
    recommendations: 0,
  };
  private totalGeminiRequests = 0;
  private tokenUsage: TokenUsageMetrics = {
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  private truncationEvents = 0;
  private retryEvents = 0;
  private partialRecommendations = false;

  constructor(scanId?: string) {
    this.scanId = scanId || `scan_${crypto.randomUUID().slice(0, 12)}`;
    this.startedAtMs = Date.now();
  }

  setImageDimensions(width: number, height: number): void {
    this.imageDimensions = { width, height };
  }

  recordGeminiRequest(usage?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  }): void {
    this.totalGeminiRequests += 1;
    if (usage) {
      this.tokenUsage.promptTokens += usage.promptTokenCount ?? 0;
      this.tokenUsage.outputTokens += usage.candidatesTokenCount ?? 0;
      this.tokenUsage.totalTokens += usage.totalTokenCount ?? 0;
    }
  }

  recordTruncationEvent(): void {
    this.truncationEvents += 1;
  }

  recordRetryEvent(): void {
    this.retryEvents += 1;
  }

  recordStageDuration(
    stage: "detection" | "matching" | "recommendations",
    durationMs: number
  ): void {
    this.stageDurationsMs[stage] = Math.max(0, Math.round(durationMs));
  }

  setDetectionMetrics(metrics: {
    detectedCount: number;
    duplicatesReconciled: number;
    uncertainCount: number;
    finalBookCount: number;
  }): void {
    this.detectedCount = metrics.detectedCount;
    this.duplicatesReconciled = metrics.duplicatesReconciled;
    this.uncertainCount = metrics.uncertainCount;
    this.finalBookCount = metrics.finalBookCount;
  }

  setRecommendationMetrics(metrics: {
    recommendationsGenerated: number;
    recommendationsFailedOrIncomplete: number;
    partialRecommendations: boolean;
  }): void {
    this.recommendationsGenerated = metrics.recommendationsGenerated;
    this.recommendationsFailedOrIncomplete =
      metrics.recommendationsFailedOrIncomplete;
    this.partialRecommendations = metrics.partialRecommendations;
  }

  getSummary(): ScanDiagnosticsSummary {
    return {
      scanId: this.scanId,
      imageDimensions: this.imageDimensions,
      detectedCount: this.detectedCount,
      duplicatesReconciled: this.duplicatesReconciled,
      uncertainCount: this.uncertainCount,
      finalBookCount: this.finalBookCount,
      recommendationsGenerated: this.recommendationsGenerated,
      recommendationsFailedOrIncomplete: this.recommendationsFailedOrIncomplete,
      stageDurationsMs: {
        ...this.stageDurationsMs,
        total: Math.max(0, Date.now() - this.startedAtMs),
      },
      totalGeminiRequests: this.totalGeminiRequests,
      tokenUsage: { ...this.tokenUsage },
      truncationEvents: this.truncationEvents,
      retryEvents: this.retryEvents,
      partialRecommendations: this.partialRecommendations,
    };
  }

  emitLog(): void {
    if (!SCANNER_CONFIG.diagnosticsEnabled) return;
    console.info(
      "[ShelfSeeker:ScanDiagnostics]",
      JSON.stringify(this.getSummary())
    );
  }
}

export function logGoodreadsSyncDiagnostics(
  summary: GoodreadsSyncDiagnosticsSummary
): void {
  if (!SCANNER_CONFIG.diagnosticsEnabled) return;
  console.info("[ShelfSeeker:GoodreadsDiagnostics]", JSON.stringify(summary));
}
