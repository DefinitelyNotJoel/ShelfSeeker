import { GEMINI_CONFIG } from "../config/geminiConfig";
import {
  BOOK_RECOMMENDATION_SYSTEM_INSTRUCTION,
  buildBookRecommendationPrompt,
  type RecommendationPromptBookItem,
  type RecommendationPromptTasteContext,
} from "../prompts/bookRecommendation";
import {
  BOOK_RECOMMENDATION_RESPONSE_SCHEMA,
  validateRecommendationResponse,
} from "../schemas/bookRecommendationSchema";
import type {
  BookRecommendationItem,
  DetectedBook,
  DeterministicMatchResult,
  EnrichedBook,
  ScanProgressEvent,
  UserReadingPreferencesInput,
} from "../types";
import type { ScanDiagnosticsCollector } from "./diagnostics";
import { GeminiTruncationError, generateStructuredJson } from "./geminiService";
import {
  buildRecommendationTasteContext,
  matchDetectedBookToHistory,
  normalizeReadingHistoryInput,
} from "./readingHistoryMatcher";

export type RecommendationBatchExecutor = (
  batch: RecommendationPromptBookItem[],
  tasteContext: RecommendationPromptTasteContext
) => Promise<BookRecommendationItem[]>;

export interface RecommendationStageOutput {
  books: EnrichedBook[];
  recommendationsGenerated: number;
  recommendationsUnavailable: number;
  partialRecommendations: boolean;
  recommendationWarning?: string;
}

function chunkArray<T>(items: T[], chunkSize: number): T[][] {
  const size = Math.max(1, chunkSize);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Executes a single recommendation batch and automatically subdivides into smaller sub-batches
 * if output truncation occurs, preserving successful partial sub-batches rather than failing the whole shelf.
 */
async function executeBatchWithAdaptiveSplit(
  batch: RecommendationPromptBookItem[],
  tasteContext: RecommendationPromptTasteContext,
  executor: RecommendationBatchExecutor,
  minSplitSize: number
): Promise<{
  resultsById: Map<string, BookRecommendationItem>;
  hadFailure: boolean;
}> {
  const resultsById = new Map<string, BookRecommendationItem>();

  try {
    const items = await executor(batch, tasteContext);
    for (const item of items) {
      resultsById.set(item.detectionId, item);
    }
    const missingCount = batch.filter((b) => !resultsById.has(b.detectionId)).length;
    return {
      resultsById,
      hadFailure: missingCount > 0,
    };
  } catch (error) {
    // If the batch can be split into smaller halves (especially on truncation or JSON size limits), split and recover!
    if (
      batch.length > 1 &&
      (error instanceof GeminiTruncationError || batch.length > minSplitSize)
    ) {
      const mid = Math.ceil(batch.length / 2);
      const left = batch.slice(0, mid);
      const right = batch.slice(mid);

      const [leftOutcome, rightOutcome] = await Promise.all([
        executeBatchWithAdaptiveSplit(left, tasteContext, executor, minSplitSize),
        executeBatchWithAdaptiveSplit(right, tasteContext, executor, minSplitSize),
      ]);

      for (const [k, v] of leftOutcome.resultsById.entries()) {
        resultsById.set(k, v);
      }
      for (const [k, v] of rightOutcome.resultsById.entries()) {
        resultsById.set(k, v);
      }

      return {
        resultsById,
        hadFailure: leftOutcome.hadFailure || rightOutcome.hadFailure,
      };
    }

    return {
      resultsById,
      hadFailure: true,
    };
  }
}

export async function generateRecommendationsForInventory(params: {
  detectedBooks: DetectedBook[];
  preferences?: UserReadingPreferencesInput;
  diagnostics?: ScanDiagnosticsCollector;
  onProgress?: (event: ScanProgressEvent) => void;
  batchSizeOverride?: number;
  customBatchExecutor?: RecommendationBatchExecutor;
}): Promise<RecommendationStageOutput> {
  const {
    detectedBooks,
    preferences,
    diagnostics,
    onProgress,
    batchSizeOverride,
    customBatchExecutor,
  } = params;

  if (detectedBooks.length === 0) {
    diagnostics?.setRecommendationMetrics({
      recommendationsGenerated: 0,
      recommendationsFailedOrIncomplete: 0,
      partialRecommendations: false,
    });
    return {
      books: [],
      recommendationsGenerated: 0,
      recommendationsUnavailable: 0,
      partialRecommendations: false,
    };
  }

  // 1. Deterministic reading history matching
  const matchStart = Date.now();
  const normalizedHistory = normalizeReadingHistoryInput(preferences);
  const matchMap = new Map<string, DeterministicMatchResult>();

  for (const book of detectedBooks) {
    matchMap.set(
      book.detectionId,
      matchDetectedBookToHistory(book, normalizedHistory)
    );
  }

  const tasteContext = buildRecommendationTasteContext(
    detectedBooks,
    normalizedHistory,
    preferences
  );
  diagnostics?.recordStageDuration("matching", Date.now() - matchStart);

  const deterministicReadCount = Array.from(matchMap.values()).filter(
    (m) => m.alreadyRead
  ).length;
  const toReadMatchCount = Array.from(matchMap.values()).filter(
    (m) => m.onToReadList
  ).length;

  onProgress?.({
    type: "progress",
    stage: "matching",
    message:
      normalizedHistory.length > 0
        ? `Cross-referenced ${detectedBooks.length} shelf books against ${normalizedHistory.length} library records (${deterministicReadCount} already read${
            toReadMatchCount > 0 ? `, ${toReadMatchCount} on your To-Read list` : ""
          }).`
        : `Prepared ${detectedBooks.length} detected books for personalized scoring.`,
  });

  // 2. Build text-only batch inputs for Stage 3
  const promptItems: RecommendationPromptBookItem[] = detectedBooks.map(
    (book) => {
      const m = matchMap.get(book.detectionId)!;
      return {
        detectionId: book.detectionId,
        title: book.title,
        author: book.author || "Unknown Author",
        rawSpineText: book.rawSpineText,
        confidenceLevel: book.confidenceLevel,
        deterministicAlreadyRead: m.alreadyRead,
        onToReadList: m.onToReadList,
        currentlyReading: m.currentlyReading,
        matchedUserRating: m.matchedEntry?.userRating,
      };
    }
  );

  const batchSize =
    batchSizeOverride ?? GEMINI_CONFIG.recommendation.batchSize;
  const batches = chunkArray(promptItems, batchSize);

  const defaultExecutor: RecommendationBatchExecutor = async (batch, context) =>
    generateStructuredJson<BookRecommendationItem[]>({
      stageName: "Stage 2 Personalized Recommendations",
      systemInstruction: BOOK_RECOMMENDATION_SYSTEM_INSTRUCTION,
      promptText: buildBookRecommendationPrompt(batch, context),
      responseSchema: BOOK_RECOMMENDATION_RESPONSE_SCHEMA,
      stageConfig: GEMINI_CONFIG.recommendation,
      validator: validateRecommendationResponse,
      diagnostics,
    });

  const executor = customBatchExecutor ?? defaultExecutor;

  // 3. Process batches concurrently (bounded by batchConcurrency) for low latency
  const recStart = Date.now();
  const mergedRecommendations = new Map<string, BookRecommendationItem>();
  let anyBatchHadFailure = false;
  let completedBatches = 0;

  onProgress?.({
    type: "progress",
    stage: "stage2",
    message: `Stage 2/2: Scoring personalized recommendations${
      batches.length > 1 ? ` across ${batches.length} parallel batches` : ""
    }...`,
  });

  const concurrency = Math.min(
    Math.max(1, GEMINI_CONFIG.recommendation.batchConcurrency),
    batches.length
  );
  let nextBatchIdx = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextBatchIdx < batches.length) {
        const idx = nextBatchIdx++;
        const batch = batches[idx];
        const outcome = await executeBatchWithAdaptiveSplit(
          batch,
          tasteContext,
          executor,
          GEMINI_CONFIG.recommendation.minBatchSizeOnRetry
        );

        for (const [detId, rec] of outcome.resultsById.entries()) {
          mergedRecommendations.set(detId, rec);
        }
        if (outcome.hadFailure) {
          anyBatchHadFailure = true;
        }
        completedBatches++;

        onProgress?.({
          type: "progress",
          stage: "stage2",
          message: `Scored batch ${completedBatches}/${batches.length} (${mergedRecommendations.size}/${detectedBooks.length} books enriched).`,
        });
      }
    })
  );

  diagnostics?.recordStageDuration("recommendations", Date.now() - recStart);

  // 4. Merge back 1-to-1 into finalized detection inventory WITHOUT omitting or replacing any book
  let recommendationsGenerated = 0;
  let recommendationsUnavailable = 0;

  const enrichedBooks: EnrichedBook[] = detectedBooks.map((book) => {
    const detMatch = matchMap.get(book.detectionId)!;
    const rec = mergedRecommendations.get(book.detectionId);
    const displayAuthor = book.author || "Author Unclear on Spine";

    if (!rec) {
      recommendationsUnavailable++;
      return {
        detectionId: book.detectionId,
        title: book.title,
        author: displayAuthor,
        rawSpineText: book.rawSpineText,
        confidence: book.confidenceScore,
        confidenceLevel: book.confidenceLevel,
        alreadyRead: detMatch.alreadyRead,
        onToReadList: detMatch.onToReadList || undefined,
        currentlyReading: detMatch.currentlyReading || undefined,
        matchedHistoryRating: detMatch.matchedEntry?.userRating,
        recommendationAvailable: false,
        recommendationScore: detMatch.onToReadList ? 8 : 0,
        recommendationReason: detMatch.onToReadList
          ? "This book is on your Goodreads To-Read shelf, though full AI recommendation details were unavailable for this batch."
          : "Identified on the bookshelf, but personalized recommendation scoring was unavailable for this item.",
        genre: "Unavailable",
        synopsis: "Synopsis unavailable due to an incomplete recommendation batch.",
        shelfLocation: book.shelfLocation,
        shelfRow: book.shelfRow,
        positionInRow: book.positionInRow,
        boundingBox: book.boundingBox,
      };
    }

    recommendationsGenerated++;

    // Deterministic reading-history truth always takes precedence over LLM hallucinated "alreadyRead"
    const finalAlreadyRead = detMatch.alreadyRead;

    // Apply To-Read boost if book is on user's Goodreads To-Read shelf
    let finalScore = Math.max(1, Math.min(10, Math.round(rec.recommendationScore)));
    let finalReason = rec.recommendationReason;
    if (detMatch.onToReadList && !finalAlreadyRead) {
      finalScore = Math.max(finalScore, Math.min(10, finalScore + 2), 8);
      if (!/to-read/i.test(finalReason)) {
        finalReason = `On your Goodreads To-Read list! ${finalReason}`;
      }
    }

    return {
      detectionId: book.detectionId,
      title: book.title,
      author: displayAuthor,
      rawSpineText: book.rawSpineText,
      confidence: book.confidenceScore,
      confidenceLevel: book.confidenceLevel,
      alreadyRead: finalAlreadyRead,
      onToReadList: detMatch.onToReadList || undefined,
      currentlyReading: detMatch.currentlyReading || undefined,
      matchedHistoryRating: detMatch.matchedEntry?.userRating,
      recommendationAvailable: true,
      recommendationScore: finalScore,
      recommendationReason: finalReason,
      genre: rec.genre || "General",
      synopsis: rec.synopsis || "No synopsis available.",
      shelfLocation: book.shelfLocation,
      shelfRow: book.shelfRow,
      positionInRow: book.positionInRow,
      boundingBox: book.boundingBox,
    };
  });

  // Strict invariant check: returned count MUST match finalized detection inventory
  if (enrichedBooks.length !== detectedBooks.length) {
    throw new Error(
      `Inventory preservation check failed: expected ${detectedBooks.length} books, got ${enrichedBooks.length}.`
    );
  }

  const partialRecommendations =
    anyBatchHadFailure || recommendationsUnavailable > 0;

  diagnostics?.setRecommendationMetrics({
    recommendationsGenerated,
    recommendationsFailedOrIncomplete: recommendationsUnavailable,
    partialRecommendations,
  });

  const recommendationWarning =
    recommendationsUnavailable > 0
      ? `Recommendations were unavailable for ${recommendationsUnavailable} of ${detectedBooks.length} identified books; all detected titles were preserved.`
      : undefined;

  return {
    books: enrichedBooks,
    recommendationsGenerated,
    recommendationsUnavailable,
    partialRecommendations,
    recommendationWarning,
  };
}
