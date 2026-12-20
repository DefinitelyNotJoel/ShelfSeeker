import sharp from "sharp";
import { GEMINI_CONFIG } from "../config/geminiConfig";
import {
  BOOK_IDENTIFICATION_SYSTEM_INSTRUCTION,
  buildBookIdentificationPrompt,
} from "../prompts/bookIdentification";
import {
  BOOK_IDENTIFICATION_RESPONSE_SCHEMA,
  validateIdentificationResponse,
} from "../schemas/bookIdentificationSchema";
import type {
  BoundingBox,
  DetectedBook,
  RawDetectedBookItem,
  ScanProgressEvent,
} from "../types";
import type { ScanDiagnosticsCollector } from "./diagnostics";
import { generateStructuredJson } from "./geminiService";

export interface ReconciliationResult {
  books: DetectedBook[];
  duplicatesReconciled: number;
}

export interface BookshelfScanStageResult {
  books: DetectedBook[];
  imageDimensions: { width: number; height: number };
  detectedCount: number;
  duplicatesReconciled: number;
  uncertainCount: number;
}

const STOP_WORDS = new Set(["the", "a", "an"]);

export function normalizeCompareText(value: string): string {
  if (!value) return "";
  const cleaned = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const tokens = cleaned.split(" ").filter(Boolean);
  if (tokens.length > 1 && STOP_WORDS.has(tokens[0])) {
    tokens.shift();
  }
  return tokens.join(" ");
}

function tokenJaccardSimilarity(a: string, b: string): number {
  const normA = normalizeCompareText(a);
  const normB = normalizeCompareText(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  if (
    (normA.length >= 5 && normB.includes(normA)) ||
    (normB.length >= 5 && normA.includes(normB))
  ) {
    const shorter = Math.min(normA.length, normB.length);
    const longer = Math.max(normA.length, normB.length);
    if (shorter / longer >= 0.55) {
      return 0.86;
    }
  }

  const setA = new Set(normA.split(" ").filter((t) => t.length > 1));
  const setB = new Set(normB.split(" ").filter((t) => t.length > 1));
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function areAuthorsCompatible(authorA: string, authorB: string): boolean {
  const normA = normalizeCompareText(authorA);
  const normB = normalizeCompareText(authorB);
  if (!normA || !normB) return true;
  if (normA === normB) return true;

  const tokensA = normA.split(" ");
  const tokensB = normB.split(" ");
  const lastA = tokensA[tokensA.length - 1];
  const lastB = tokensB[tokensB.length - 1];
  if (lastA && lastB && lastA.length >= 3 && lastA === lastB) {
    return true;
  }
  return tokenJaccardSimilarity(normA, normB) >= 0.5;
}

function computeBoxIoU(a: BoundingBox, b: BoundingBox): number {
  const interXMin = Math.max(a.xmin, b.xmin);
  const interYMin = Math.max(a.ymin, b.ymin);
  const interXMax = Math.min(a.xmax, b.xmax);
  const interYMax = Math.min(a.ymax, b.ymax);

  const interW = Math.max(0, interXMax - interXMin);
  const interH = Math.max(0, interYMax - interYMin);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const areaA = Math.max(0.0001, (a.xmax - a.xmin) * (a.ymax - a.ymin));
  const areaB = Math.max(0.0001, (b.xmax - b.xmin) * (b.ymax - b.ymin));
  const minArea = Math.min(areaA, areaB);

  const iou = interArea / (areaA + areaB - interArea);
  const containment = interArea / minArea;
  return Math.max(iou, containment * 0.75);
}

function boxCenter(box: BoundingBox): { cx: number; cy: number; w: number; h: number } {
  return {
    cx: (box.xmin + box.xmax) / 2,
    cy: (box.ymin + box.ymax) / 2,
    w: Math.max(0.01, box.xmax - box.xmin),
    h: Math.max(0.02, box.ymax - box.ymin),
  };
}

/**
 * Determines whether two detections refer to the exact same physical spine position
 * while preserving legitimate duplicate physical copies sitting at different positions on the shelf.
 */
export function areSamePhysicalBookCopy(
  existing: DetectedBook,
  candidate: {
    title: string;
    author: string;
    shelfRow: number;
    positionInRow: number;
    boundingBox?: BoundingBox;
  }
): boolean {
  const titleSim = tokenJaccardSimilarity(existing.title, candidate.title);
  const authorsCompat = areAuthorsCompatible(existing.author, candidate.author);

  if (existing.boundingBox && candidate.boundingBox) {
    const iou = computeBoxIoU(existing.boundingBox, candidate.boundingBox);
    const c1 = boxCenter(existing.boundingBox);
    const c2 = boxCenter(candidate.boundingBox);
    const dx = Math.abs(c1.cx - c2.cx);
    const dy = Math.abs(c1.cy - c2.cy);
    const avgW = (c1.w + c2.w) / 2;
    const avgH = (c1.h + c2.h) / 2;

    const spatiallySameSpot =
      iou >= 0.32 ||
      (dx <= Math.max(0.038, avgW * 0.85) && dy <= Math.max(0.08, avgH * 0.55));

    if (!spatiallySameSpot) {
      return false;
    }

    if (titleSim >= 0.55 && authorsCompat) {
      return true;
    }
    if (
      (existing.confidenceLevel === "uncertain" || titleSim >= 0.4) &&
      iou >= 0.5
    ) {
      return true;
    }
    return false;
  }

  if (titleSim < 0.78 || !authorsCompat) {
    return false;
  }

  return (
    existing.shelfRow === candidate.shelfRow &&
    Math.abs(existing.positionInRow - candidate.positionInRow) <= 1
  );
}

function shouldUpgradeExistingDetection(
  existing: DetectedBook,
  candidate: RawDetectedBookItem
): boolean {
  if (
    existing.confidenceLevel === "uncertain" &&
    candidate.confidenceLevel === "confirmed"
  ) {
    return true;
  }
  if (
    existing.confidenceLevel === candidate.confidenceLevel &&
    candidate.confidenceScore > existing.confidenceScore + 0.08
  ) {
    return true;
  }
  if (!existing.author && candidate.author && candidate.confidenceLevel === "confirmed") {
    return true;
  }
  return false;
}

/**
 * Normalizes, deduplicates same-position glitches (while preserving distinct physical copies),
 * and sorts detected books top-to-bottom, left-to-right with stable unique detectionIds.
 */
export function finalizeDetections(
  rawDetections: RawDetectedBookItem[]
): ReconciliationResult {
  const inventory: DetectedBook[] = [];
  let duplicatesReconciled = 0;

  for (const item of rawDetections) {
    const candidateBook: DetectedBook = {
      detectionId: item.detectionId,
      title: item.title.trim(),
      author: (item.author || "").trim(),
      rawSpineText: (item.rawSpineText || item.title).trim(),
      confidenceLevel: item.confidenceLevel,
      confidenceScore: item.confidenceScore,
      shelfRow: item.shelfRow,
      positionInRow: item.positionInRow,
      shelfLocation: item.shelfLocation,
      orientation: item.orientation || "vertical",
      boundingBox: item.boundingBox ?? undefined,
      sourcePass: "stage1",
    };

    const existingMatch = inventory.find((existing) =>
      areSamePhysicalBookCopy(existing, {
        title: candidateBook.title,
        author: candidateBook.author,
        shelfRow: candidateBook.shelfRow,
        positionInRow: candidateBook.positionInRow,
        boundingBox: candidateBook.boundingBox,
      })
    );

    if (existingMatch) {
      duplicatesReconciled++;
      if (shouldUpgradeExistingDetection(existingMatch, item)) {
        existingMatch.title = candidateBook.title;
        if (candidateBook.author) existingMatch.author = candidateBook.author;
        existingMatch.confidenceLevel = candidateBook.confidenceLevel;
        existingMatch.confidenceScore = candidateBook.confidenceScore;
      } else if (!existingMatch.author && candidateBook.author) {
        existingMatch.author = candidateBook.author;
      }
    } else {
      inventory.push(candidateBook);
    }
  }

  inventory.sort((a, b) => {
    if (a.shelfRow !== b.shelfRow) return a.shelfRow - b.shelfRow;
    if (a.boundingBox && b.boundingBox) {
      const cxA = (a.boundingBox.xmin + a.boundingBox.xmax) / 2;
      const cxB = (b.boundingBox.xmin + b.boundingBox.xmax) / 2;
      if (Math.abs(cxA - cxB) > 0.01) return cxA - cxB;
    }
    return a.positionInRow - b.positionInRow;
  });

  const rowCounters = new Map<number, number>();
  inventory.forEach((book, index) => {
    const nextPos = (rowCounters.get(book.shelfRow) || 0) + 1;
    rowCounters.set(book.shelfRow, nextPos);
    book.positionInRow = nextPos;
    book.detectionId = `book-${index + 1}`;
  });

  return {
    books: inventory,
    duplicatesReconciled,
  };
}

export async function scanBookshelfInventory(params: {
  mimeType: string;
  base64Data: string;
  diagnostics: ScanDiagnosticsCollector;
  onProgress?: (event: ScanProgressEvent) => void;
}): Promise<BookshelfScanStageResult> {
  const { mimeType, base64Data, diagnostics, onProgress } = params;
  const rawBuffer = Buffer.from(base64Data, "base64");

  const orientedImage = sharp(rawBuffer).rotate();
  const metadata = await orientedImage.metadata();
  const width = metadata.width || 1200;
  const height = metadata.height || 900;
  diagnostics.setImageDimensions(width, height);

  const needsOrientationNormalize =
    typeof metadata.orientation === "number" && metadata.orientation > 1;
  const workingBase64 = needsOrientationNormalize
    ? (await orientedImage.jpeg({ quality: 95 }).toBuffer()).toString("base64")
    : base64Data;
  const workingMime = needsOrientationNormalize ? "image/jpeg" : mimeType;

  onProgress?.({
    type: "progress",
    stage: "stage1",
    message: `Stage 1/2: Identifying visible books across the bookshelf (${width}x${height}px)...`,
  });

  const detectionStart = Date.now();
  const rawDetections = await generateStructuredJson<RawDetectedBookItem[]>({
    stageName: "Stage 1 Book Identification",
    systemInstruction: BOOK_IDENTIFICATION_SYSTEM_INSTRUCTION,
    promptText: buildBookIdentificationPrompt(),
    imagePart: {
      mimeType: workingMime,
      base64Data: workingBase64,
    },
    responseSchema: BOOK_IDENTIFICATION_RESPONSE_SCHEMA,
    stageConfig: GEMINI_CONFIG.identification,
    validator: (parsed) => validateIdentificationResponse(parsed, "s1"),
    diagnostics,
  });

  const finalized = finalizeDetections(rawDetections);
  diagnostics.recordStageDuration("detection", Date.now() - detectionStart);

  const uncertainCount = finalized.books.filter(
    (b) => b.confidenceLevel === "uncertain"
  ).length;

  diagnostics.setDetectionMetrics({
    detectedCount: rawDetections.length,
    duplicatesReconciled: finalized.duplicatesReconciled,
    uncertainCount,
    finalBookCount: finalized.books.length,
  });

  onProgress?.({
    type: "progress",
    stage: "stage1",
    message: `Stage 1 complete: Identified ${finalized.books.length} ${
      finalized.books.length === 1 ? "book" : "books"
    }${uncertainCount > 0 ? ` (${uncertainCount} uncertain)` : ""}.`,
    detail: {
      detectedCount: finalized.books.length,
      uncertainCount,
    },
  });

  return {
    books: finalized.books,
    imageDimensions: { width, height },
    detectedCount: rawDetections.length,
    duplicatesReconciled: finalized.duplicatesReconciled,
    uncertainCount,
  };
}
