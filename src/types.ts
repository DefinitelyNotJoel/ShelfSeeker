import type { StructuredReadingBook } from "./utils/goodreadsCsv";

export interface BookBoundingBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface Book {
  detectionId?: string;
  title: string;
  author: string;
  rawSpineText?: string;
  confidence: number; // 0 to 1 indicating detection confidence
  confidenceLevel?: "confirmed" | "uncertain";
  alreadyRead: boolean;
  onToReadList?: boolean;
  currentlyReading?: boolean;
  matchedHistoryRating?: number;
  recommendationAvailable?: boolean;
  recommendationScore: number; // 1 to 10 scale (0 when recommendationAvailable === false)
  recommendationReason: string;
  genre: string;
  synopsis: string;
  shelfLocation: string; // Physical location description (e.g. "Top shelf, 3rd book from the left")
  shelfRow?: number;
  positionInRow?: number;
  boundingBox?: BookBoundingBox;
}

export interface ReadingPreferences {
  goodreadsUserId: string;
  favoriteGenres: string[];
  readBooks: string[]; // Maintained in sync with completed ("read") titles for backward compatibility
  readingHistory: StructuredReadingBook[];
  notes: string;
}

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

export interface GoodreadsSyncFeedback {
  status: "success" | "partial" | "empty" | "failed";
  statusLabel:
    | "Successful synchronization"
    | "Partial synchronization"
    | "No reading history available"
    | "Failed synchronization";
  booksImported: number;
  pagesRetrieved: number;
  message: string;
}

export interface ScanHistoryItem {
  id: string;
  timestamp: number;
  books: Book[];
  notes?: string;
}

export interface PresetShelf {
  id: string;
  name: string;
  description: string;
  category: string;
  imageUrl: string;
}
