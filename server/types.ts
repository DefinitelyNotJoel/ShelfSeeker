export type IdentificationConfidenceLevel = "confirmed" | "uncertain";

export interface BoundingBox {
  ymin: number; // Normalized 0.0 - 1.0 relative to full image height
  xmin: number; // Normalized 0.0 - 1.0 relative to full image width
  ymax: number; // Normalized 0.0 - 1.0 relative to full image height
  xmax: number; // Normalized 0.0 - 1.0 relative to full image width
}

export interface RawDetectedBookItem {
  detectionId: string;
  title: string;
  author?: string;
  rawSpineText: string;
  confidenceLevel: IdentificationConfidenceLevel;
  confidenceScore: number;
  shelfRow: number;
  positionInRow: number;
  shelfLocation: string;
  orientation?: "vertical" | "horizontal" | "angled";
  boundingBox?: BoundingBox | null;
}

export interface DetectedBook {
  detectionId: string;
  title: string;
  author: string;
  rawSpineText: string;
  confidenceLevel: IdentificationConfidenceLevel;
  confidenceScore: number;
  shelfRow: number;
  positionInRow: number;
  shelfLocation: string;
  orientation: "vertical" | "horizontal" | "angled";
  boundingBox?: BoundingBox;
  sourcePass: "stage1" | "stage2_recovered" | "stage2_upgraded";
}

export type ReadingShelfType = "read" | "to-read" | "currently-reading";
export type ReadingEntrySource = "goodreads-sync" | "goodreads-csv" | "manual";

export interface ReadingHistoryEntry {
  title: string;
  author?: string;
  goodreadsBookId?: string;
  userRating?: number; // 1-5 when rated; undefined or 0 when unrated
  shelf: ReadingShelfType;
  source: ReadingEntrySource;
}

export interface UserReadingPreferencesInput {
  goodreadsUserId?: string;
  favoriteGenres?: string[];
  readBooks?: string[];
  readingHistory?: ReadingHistoryEntry[];
  notes?: string;
}

export interface DeterministicMatchResult {
  alreadyRead: boolean;
  onToReadList: boolean;
  currentlyReading: boolean;
  matchBasis: "goodreads_id" | "title_author" | "alternate_edition" | "title_only_legacy" | "none";
  matchedEntry?: ReadingHistoryEntry;
}

export interface BookRecommendationItem {
  detectionId: string;
  genre: string;
  synopsis: string;
  recommendationScore: number;
  recommendationReason: string;
  alreadyRead: boolean;
}

export interface EnrichedBook {
  detectionId: string;
  title: string;
  author: string;
  rawSpineText: string;
  confidence: number;
  confidenceLevel: IdentificationConfidenceLevel;
  alreadyRead: boolean;
  onToReadList?: boolean;
  currentlyReading?: boolean;
  matchedHistoryRating?: number;
  recommendationAvailable: boolean;
  recommendationScore: number;
  recommendationReason: string;
  genre: string;
  synopsis: string;
  shelfLocation: string;
  shelfRow: number;
  positionInRow: number;
  boundingBox?: BoundingBox;
}

export type ScanProgressEvent =
  | {
      type: "progress";
      stage: "stage1" | "stage2" | "matching" | "stage3";
      message: string;
      detail?: Record<string, number | string | boolean>;
    }
  | {
      type: "complete";
      books: EnrichedBook[];
      meta: ScanResponseMeta;
    }
  | {
      type: "error";
      error: string;
    };

export interface ScanResponseMeta {
  scanId: string;
  stage1DetectedCount: number;
  regionsAnalyzed: number;
  stage2RecoveredCount: number;
  stage2UpgradedCount: number;
  duplicatesReconciled: number;
  uncertainCount: number;
  finalBookCount: number;
  recommendationsGenerated: number;
  recommendationsUnavailable: number;
  verificationIncomplete: boolean;
  verificationWarning?: string;
  partialRecommendations: boolean;
  recommendationWarning?: string;
}

export type GoodreadsSyncStatus =
  | "success"
  | "partial"
  | "empty"
  | "failed";

export interface GoodreadsSyncResult {
  status: GoodreadsSyncStatus;
  statusLabel:
    | "Successful synchronization"
    | "Partial synchronization"
    | "No reading history available"
    | "Failed synchronization";
  normalizedUserId: string;
  books: ReadingHistoryEntry[];
  pagesRetrieved: number;
  booksImported: number;
  duplicatesRemoved: number;
  message: string;
  error?: string;
}
