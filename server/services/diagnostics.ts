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
  stage1DetectedCount: number;
  regionsAnalyzed: number;
  stage2RecoveredCount: number;
  stage2UpgradedCount: number;
  duplicatesReconciled: number;
  uncertainCount: number;
  finalBookCount: number;
  recommendationsGenerated: number;
  recommendationsFailedOrIncomplete: number;
  stageDurationsMs: {
    stage1: number;
    stage2: number;
    matching: number;
    stage3: number;
    total: number;
  };
  totalGeminiRequests: number;
  tokenUsage: TokenUsageMetrics;
  truncationEvents: number;
  retryEvents: number;
  verificationIncomplete: boolean;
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
  private stage1DetectedCount = 0;
  private regionsAnalyzed = 0;
  private stage2RecoveredCount = 0;
  private stage2UpgradedCount = 0;
  private duplicatesReconciled = 0;
  private uncertainCount = 0;
  private finalBookCount = 0;
  private recommendationsGenerated = 0;
  private recommendationsFailedOrIncomplete = 0;
  private stageDurationsMs = {
    stage1: 0,
    stage2: 0,
    matching: 0,
    stage3: 0,
  };
  private totalGeminiRequests = 0;
  private tokenUsage: TokenUsageMetrics = {
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  private truncationEvents = 0;
  private retryEvents = 0;
  private verificationIncomplete = false;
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
    stage: "stage1" | "stage2" | "matching" | "stage3",
    durationMs: number
  ): void {
    this.stageDurationsMs[stage] = Math.max(0, Math.round(durationMs));
  }

  setDetectionMetrics(metrics: {
    stage1DetectedCount: number;
    regionsAnalyzed: number;
    stage2RecoveredCount: number;
    stage2UpgradedCount: number;
    duplicatesReconciled: number;
    uncertainCount: number;
    finalBookCount: number;
    verificationIncomplete: boolean;
  }): void {
    this.stage1DetectedCount = metrics.stage1DetectedCount;
    this.regionsAnalyzed = metrics.regionsAnalyzed;
    this.stage2RecoveredCount = metrics.stage2RecoveredCount;
    this.stage2UpgradedCount = metrics.stage2UpgradedCount;
    this.duplicatesReconciled = metrics.duplicatesReconciled;
    this.uncertainCount = metrics.uncertainCount;
    this.finalBookCount = metrics.finalBookCount;
    this.verificationIncomplete = metrics.verificationIncomplete;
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
      stage1DetectedCount: this.stage1DetectedCount,
      regionsAnalyzed: this.regionsAnalyzed,
      stage2RecoveredCount: this.stage2RecoveredCount,
      stage2UpgradedCount: this.stage2UpgradedCount,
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
      verificationIncomplete: this.verificationIncomplete,
      partialRecommendations: this.partialRecommendations,
    };
  }

  emitLog(): void {
    if (!SCANNER_CONFIG.diagnosticsEnabled) return;
    // Strict redaction guarantee: only numeric/structural counters and scan ID are logged.
    // Never logs API keys, image buffers, reading histories, or user notes.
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
  // Never logs raw book lists or user identifiers beyond structural sync metrics.
  console.info("[ShelfSeeker:GoodreadsDiagnostics]", JSON.stringify(summary));
}
