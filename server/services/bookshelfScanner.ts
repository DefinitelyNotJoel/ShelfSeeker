import sharp from "sharp";
import { GEMINI_CONFIG } from "../config/geminiConfig";
import { SCANNER_CONFIG, type SecondaryScannerConfig } from "../config/scannerConfig";
import {
  BOOK_IDENTIFICATION_SYSTEM_INSTRUCTION,
  buildBookIdentificationPrompt,
} from "../prompts/bookIdentification";
import {
  BOOK_VERIFICATION_SYSTEM_INSTRUCTION,
  buildBookVerificationPrompt,
} from "../prompts/bookVerification";
import {
  BOOK_IDENTIFICATION_RESPONSE_SCHEMA,
  validateIdentificationResponse,
} from "../schemas/bookIdentificationSchema";
import {
  BOOK_VERIFICATION_RESPONSE_SCHEMA,
  validateVerificationResponse,
} from "../schemas/bookVerificationSchema";
import type {
  BoundingBox,
  DetectedBook,
  RawDetectedBookItem,
  ScanProgressEvent,
} from "../types";
import type { ScanDiagnosticsCollector } from "./diagnostics";
import { generateStructuredJson } from "./geminiService";

export interface CropRegionPlan {
  regionId: string;
  regionLabel: string;
  normalizedBounds: BoundingBox;
  pixelExtract: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

export interface RegionalDetectionsInput {
  regionId: string;
  regionLabel: string;
  normalizedBounds: BoundingBox;
  detections: RawDetectedBookItem[];
}

export interface ReconciliationResult {
  books: DetectedBook[];
  stage2RecoveredCount: number;
  stage2UpgradedCount: number;
  duplicatesReconciled: number;
}

export interface BookshelfScanStageResult {
  books: DetectedBook[];
  imageDimensions: { width: number; height: number };
  stage1DetectedCount: number;
  regionsAnalyzed: number;
  stage2RecoveredCount: number;
  stage2UpgradedCount: number;
  duplicatesReconciled: number;
  uncertainCount: number;
  verificationIncomplete: boolean;
  verificationWarning?: string;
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
  // If one pass couldn't read the author, it is still compatible with a pass that did read it.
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

export function projectCropBoxToFullImage(
  localBox: BoundingBox | undefined | null,
  cropBounds: BoundingBox
): BoundingBox | undefined {
  if (!localBox) return undefined;
  const cropWidth = cropBounds.xmax - cropBounds.xmin;
  const cropHeight = cropBounds.ymax - cropBounds.ymin;
  if (cropWidth <= 0 || cropHeight <= 0) return undefined;

  const ymin = Math.max(0, Math.min(1, cropBounds.ymin + localBox.ymin * cropHeight));
  const ymax = Math.max(0, Math.min(1, cropBounds.ymin + localBox.ymax * cropHeight));
  const xmin = Math.max(0, Math.min(1, cropBounds.xmin + localBox.xmin * cropWidth));
  const xmax = Math.max(0, Math.min(1, cropBounds.xmin + localBox.xmax * cropWidth));

  if (ymax - ymin < 0.002 || xmax - xmin < 0.001) return undefined;

  return {
    ymin: Number(ymin.toFixed(4)),
    xmin: Number(xmin.toFixed(4)),
    ymax: Number(ymax.toFixed(4)),
    xmax: Number(xmax.toFixed(4)),
  };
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

  // Use max of standard IoU and containment ratio so a slightly tighter spine crop matches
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
 * Determines whether two detections represent the SAME physical book copy on the shelf
 * vs. two distinct physical copies occupying different shelf positions.
 */
export function areSamePhysicalBookCopy(
  existing: DetectedBook,
  candidate: {
    title: string;
    author: string;
    shelfRow: number;
    positionInRow: number;
    boundingBox?: BoundingBox;
    regionBounds?: BoundingBox;
  }
): boolean {
  const titleSim = tokenJaccardSimilarity(existing.title, candidate.title);
  const authorsCompat = areAuthorsCompatible(existing.author, candidate.author);

  // High spatial overlap check when both detections carry bounding boxes
  if (existing.boundingBox && candidate.boundingBox) {
    const iou = computeBoxIoU(existing.boundingBox, candidate.boundingBox);
    const c1 = boxCenter(existing.boundingBox);
    const c2 = boxCenter(candidate.boundingBox);
    const dx = Math.abs(c1.cx - c2.cx);
    const dy = Math.abs(c1.cy - c2.cy);
    const avgW = (c1.w + c2.w) / 2;
    const avgH = (c1.h + c2.h) / 2;

    const spatiallySameSpot =
      iou >= 0.32 || (dx <= Math.max(0.038, avgW * 0.85) && dy <= Math.max(0.08, avgH * 0.55));

    if (!spatiallySameSpot) {
      // Clearly separated physical positions! Even if title & author are 100% identical,
      // preserve legitimate duplicate physical copies at different shelf positions.
      return false;
    }

    // Same physical spine spot: match if titles are reasonably close OR one was an uncertain partial reading of the other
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

  // Fallback when bounding boxes are unavailable on one or both detections:
  // Only merge if title+author strongly match AND their shelf location/region is consistent.
  if (titleSim < 0.78 || !authorsCompat) {
    return false;
  }

  // If existing has a boundingBox and candidate came from a known crop region,
  // verify existing book actually lies inside (or right next to) that crop region.
  if (existing.boundingBox && candidate.regionBounds) {
    const c = boxCenter(existing.boundingBox);
    const margin = 0.04;
    const insideRegion =
      c.cx >= candidate.regionBounds.xmin - margin &&
      c.cx <= candidate.regionBounds.xmax + margin &&
      c.cy >= candidate.regionBounds.ymin - margin &&
      c.cy <= candidate.regionBounds.ymax + margin;
    return insideRegion;
  }

  // Pure row/position fallback when neither has boundingBox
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
 * Conservatively reconciles Stage 1 full-image detections with Stage 2 overlapping crop detections.
 * - Never discards Stage 1 detections when Stage 2 misses them.
 * - Deduplicates overlapping boundary detections of the same physical book.
 * - Preserves legitimate duplicate physical copies at distinct shelf locations.
 * - Upgrades uncertain Stage 1 detections when a high-res crop yields a clearer reading.
 */
export function reconcileDetections(
  stage1Raw: RawDetectedBookItem[],
  regionalInputs: RegionalDetectionsInput[]
): ReconciliationResult {
  const inventory: DetectedBook[] = [];
  let duplicatesReconciled = 0;
  let stage2RecoveredCount = 0;
  let stage2UpgradedCount = 0;

  // 1. Seed inventory from Stage 1 (deduplicating only self-identical same-spot glitches within Stage 1)
  for (const item of stage1Raw) {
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

  // Estimate global row bands from Stage 1 bounding boxes so recovered books get accurate shelfRow numbers
  const stage1RowCenters = new Map<number, number[]>();
  for (const book of inventory) {
    if (book.boundingBox) {
      const cy = (book.boundingBox.ymin + book.boundingBox.ymax) / 2;
      const list = stage1RowCenters.get(book.shelfRow) || [];
      list.push(cy);
      stage1RowCenters.set(book.shelfRow, list);
    }
  }
  const rowMedians: Array<{ row: number; cy: number }> = [];
  for (const [row, values] of stage1RowCenters.entries()) {
    const avg = values.reduce((acc, v) => acc + v, 0) / values.length;
    rowMedians.push({ row, cy: avg });
  }
  rowMedians.sort((a, b) => a.cy - b.cy);

  function inferGlobalShelfRow(projectedBox: BoundingBox | undefined, fallbackRow: number): number {
    if (!projectedBox || rowMedians.length === 0) return fallbackRow;
    const cy = (projectedBox.ymin + projectedBox.ymax) / 2;
    let bestRow = rowMedians[0].row;
    let bestDist = Math.abs(cy - rowMedians[0].cy);
    for (const entry of rowMedians) {
      const dist = Math.abs(cy - entry.cy);
      if (dist < bestDist) {
        bestDist = dist;
        bestRow = entry.row;
      }
    }
    return bestRow;
  }

  function formatGlobalLocation(
    projectedBox: BoundingBox | undefined,
    globalRow: number,
    fallbackLocation: string
  ): string {
    if (!projectedBox) return fallbackLocation;
    const cx = (projectedBox.xmin + projectedBox.xmax) / 2;
    const horizontalZone =
      cx < 0.22
        ? "far left side"
        : cx < 0.42
        ? "left-center section"
        : cx < 0.58
        ? "center section"
        : cx < 0.78
        ? "right-center section"
        : "far right side";

    const rowLabel =
      rowMedians.length <= 1 && globalRow === 1
        ? "Main shelf"
        : globalRow === 1
        ? "Top shelf (Row 1)"
        : `Shelf row ${globalRow} from top`;

    return `${rowLabel}, ${horizontalZone}`;
  }

  // 2. Reconcile Stage 2 regional detections
  let recoveredCounter = 0;
  for (const region of regionalInputs) {
    for (const rawDet of region.detections) {
      const projectedBox = projectCropBoxToFullImage(
        rawDet.boundingBox,
        region.normalizedBounds
      );
      const inferredRow = inferGlobalShelfRow(projectedBox, rawDet.shelfRow);

      const match = inventory.find((existing) =>
        areSamePhysicalBookCopy(existing, {
          title: rawDet.title,
          author: rawDet.author || "",
          shelfRow: inferredRow,
          positionInRow: rawDet.positionInRow,
          boundingBox: projectedBox,
          regionBounds: region.normalizedBounds,
        })
      );

      if (match) {
        duplicatesReconciled++;
        if (shouldUpgradeExistingDetection(match, rawDet)) {
          match.title = rawDet.title.trim();
          if (rawDet.author?.trim()) {
            match.author = rawDet.author.trim();
          }
          if (rawDet.rawSpineText?.trim()) {
            match.rawSpineText = rawDet.rawSpineText.trim();
          }
          match.confidenceLevel = rawDet.confidenceLevel;
          match.confidenceScore = Math.max(
            match.confidenceScore,
            rawDet.confidenceScore
          );
          if (!match.boundingBox && projectedBox) {
            match.boundingBox = projectedBox;
          }
          match.sourcePass = "stage2_upgraded";
          stage2UpgradedCount++;
        } else {
          if (!match.author && rawDet.author?.trim()) {
            match.author = rawDet.author.trim();
          }
          if (!match.boundingBox && projectedBox) {
            match.boundingBox = projectedBox;
          }
        }
      } else {
        // Newly recovered physical spine!
        recoveredCounter++;
        stage2RecoveredCount++;
        inventory.push({
          detectionId: `det-rec-${region.regionId}-${recoveredCounter}`,
          title: rawDet.title.trim(),
          author: (rawDet.author || "").trim(),
          rawSpineText: (rawDet.rawSpineText || rawDet.title).trim(),
          confidenceLevel: rawDet.confidenceLevel,
          confidenceScore: rawDet.confidenceScore,
          shelfRow: inferredRow,
          positionInRow: rawDet.positionInRow,
          shelfLocation: formatGlobalLocation(
            projectedBox,
            inferredRow,
            rawDet.shelfLocation
          ),
          orientation: rawDet.orientation || "vertical",
          boundingBox: projectedBox,
          sourcePass: "stage2_recovered",
        });
      }
    }
  }

  // 3. Sort inventory naturally top-to-bottom by shelfRow, then left-to-right, and assign clean stable detectionIds
  inventory.sort((a, b) => {
    if (a.shelfRow !== b.shelfRow) return a.shelfRow - b.shelfRow;
    if (a.boundingBox && b.boundingBox) {
      const cxA = (a.boundingBox.xmin + a.boundingBox.xmax) / 2;
      const cxB = (b.boundingBox.xmin + b.boundingBox.xmax) / 2;
      if (Math.abs(cxA - cxB) > 0.01) return cxA - cxB;
    }
    return a.positionInRow - b.positionInRow;
  });

  // Re-index positionInRow per shelfRow and ensure every detectionId is unique
  const rowCounters = new Map<number, number>();
  inventory.forEach((book, index) => {
    const nextPos = (rowCounters.get(book.shelfRow) || 0) + 1;
    rowCounters.set(book.shelfRow, nextPos);
    book.positionInRow = nextPos;
    book.detectionId = `book-${index + 1}`;
  });

  return {
    books: inventory,
    stage2RecoveredCount,
    stage2UpgradedCount,
    duplicatesReconciled,
  };
}

/**
 * Plans overlapping high-resolution regions based on image dimensions, aspect ratio,
 * Stage 1 detection density, and configured request limits.
 */
export function planOverlappingRegions(
  width: number,
  height: number,
  stage1Detections: RawDetectedBookItem[],
  config: SecondaryScannerConfig = SCANNER_CONFIG.secondaryScan
): CropRegionPlan[] {
  if (!config.enabled || config.strategy === "off" || config.maxAdditionalRequests <= 0) {
    return [];
  }

  const uncertainCount = stage1Detections.filter(
    (d) => d.confidenceLevel === "uncertain"
  ).length;
  const maxDim = Math.max(width, height);

  if (config.strategy === "adaptive") {
    const isLargeImage = maxDim >= config.minImageDimensionForTiling;
    const isDenseShelf = stage1Detections.length >= config.denseShelfBookThreshold;
    const hasUncertainSpines = uncertainCount >= config.uncertainDetectionThreshold;

    if (!isLargeImage && !isDenseShelf && !hasUncertainSpines) {
      return [];
    }
  }

  const maxRegions = config.maxAdditionalRequests;
  const overlap = config.overlapRatio;
  const aspect = width / Math.max(1, height);

  // Determine grid layout (cols x rows) bounded by maxRegions
  let cols = 2;
  let rows = 2;

  if (maxRegions === 1) {
    cols = 1;
    rows = 1;
  } else if (maxRegions === 2) {
    if (aspect >= 1.15) {
      cols = 2;
      rows = 1;
    } else {
      cols = 1;
      rows = 2;
    }
  } else if (maxRegions === 3) {
    if (aspect >= 1.2) {
      cols = 3;
      rows = 1;
    } else {
      cols = 1;
      rows = 3;
    }
  } else {
    // maxRegions >= 4
    if (aspect >= 2.2) {
      cols = Math.min(maxRegions, 4);
      rows = 1;
    } else if (aspect <= 0.48) {
      cols = 1;
      rows = Math.min(maxRegions, 4);
    } else if (maxRegions >= 6 && aspect >= 1.35) {
      cols = 3;
      rows = 2;
    } else if (maxRegions >= 6 && aspect < 0.8) {
      cols = 2;
      rows = 3;
    } else {
      cols = 2;
      rows = 2;
    }
  }

  const plans: CropRegionPlan[] = [];
  const stepX = cols === 1 ? 1 : (1 - overlap) / (cols - 1 + (1 - overlap));
  const tileW = cols === 1 ? 1 : stepX / (1 - overlap);
  const stepY = rows === 1 ? 1 : (1 - overlap) / (rows - 1 + (1 - overlap));
  const tileH = rows === 1 ? 1 : stepY / (1 - overlap);

  const rowNames =
    rows === 1
      ? ["Full-height"]
      : rows === 2
      ? ["Upper", "Lower"]
      : ["Top", "Middle", "Bottom", "Lower-Bottom"];
  const colNames =
    cols === 1
      ? ["Full-width"]
      : cols === 2
      ? ["Left", "Right"]
      : ["Left", "Center", "Right", "Far-Right"];

  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (plans.length >= maxRegions) break;
      idx++;
      const ymin = r === rows - 1 ? Math.max(0, 1 - tileH) : Math.min(1, r * stepY);
      const ymax = r === rows - 1 ? 1 : Math.min(1, ymin + tileH);
      const xmin = c === cols - 1 ? Math.max(0, 1 - tileW) : Math.min(1, c * stepX);
      const xmax = c === cols - 1 ? 1 : Math.min(1, xmin + tileW);

      const left = Math.max(0, Math.floor(xmin * width));
      const top = Math.max(0, Math.floor(ymin * height));
      const right = Math.min(width, Math.ceil(xmax * width));
      const bottom = Math.min(height, Math.ceil(ymax * height));
      const extractWidth = Math.max(1, right - left);
      const extractHeight = Math.max(1, bottom - top);

      const labelParts = [
        rows > 1 ? rowNames[Math.min(r, rowNames.length - 1)] : "",
        cols > 1 ? colNames[Math.min(c, colNames.length - 1)] : "",
      ].filter(Boolean);
      const regionLabel =
        labelParts.length > 0 ? `${labelParts.join("-")} shelf region` : `Region ${idx}`;

      plans.push({
        regionId: `reg${idx}`,
        regionLabel,
        normalizedBounds: {
          ymin: Number((top / height).toFixed(4)),
          xmin: Number((left / width).toFixed(4)),
          ymax: Number((bottom / height).toFixed(4)),
          xmax: Number((right / width).toFixed(4)),
        },
        pixelExtract: {
          left,
          top,
          width: extractWidth,
          height: extractHeight,
        },
      });
    }
  }

  return plans;
}

async function extractHighResRegionBase64(
  originalBuffer: Buffer,
  plan: CropRegionPlan,
  config: SecondaryScannerConfig
): Promise<{ base64Data: string; mimeType: string }> {
  let pipeline = sharp(originalBuffer)
    .rotate() // Respect EXIF orientation consistently
    .extract(plan.pixelExtract);

  if (
    plan.pixelExtract.width > config.maxCropDimensionPx ||
    plan.pixelExtract.height > config.maxCropDimensionPx
  ) {
    pipeline = pipeline.resize({
      width: config.maxCropDimensionPx,
      height: config.maxCropDimensionPx,
      fit: "inside",
      withoutEnlargement: true,
    });
  }

  const croppedBuffer = await pipeline
    .jpeg({ quality: config.cropJpegQuality, mozjpeg: true })
    .toBuffer();

  return {
    base64Data: croppedBuffer.toString("base64"),
    mimeType: "image/jpeg",
  };
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;

  async function next(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor++;
      try {
        const value = await worker(items[index], index);
        results[index] = { status: "fulfilled", value };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    () => next()
  );
  await Promise.all(workers);
  return results;
}

export async function scanBookshelfInventory(params: {
  mimeType: string;
  base64Data: string;
  diagnostics: ScanDiagnosticsCollector;
  onProgress?: (event: ScanProgressEvent) => void;
}): Promise<BookshelfScanStageResult> {
  const { mimeType, base64Data, diagnostics, onProgress } = params;
  const rawBuffer = Buffer.from(base64Data, "base64");

  // Normalize EXIF orientation without downscaling so Stage 1 & Stage 2 share identical coordinate orientation
  const orientedImage = sharp(rawBuffer).rotate();
  const metadata = await orientedImage.metadata();
  const width = metadata.width || 1200;
  const height = metadata.height || 900;
  diagnostics.setImageDimensions(width, height);

  // If EXIF orientation needed rotation, use the rotated lossless/high-quality buffer; otherwise preserve exact original bytes
  const needsOrientationNormalize =
    typeof metadata.orientation === "number" && metadata.orientation > 1;
  const workingBuffer = needsOrientationNormalize
    ? await orientedImage.jpeg({ quality: 95 }).toBuffer()
    : rawBuffer;
  const stage1Base64 = needsOrientationNormalize
    ? workingBuffer.toString("base64")
    : base64Data;
  const stage1Mime = needsOrientationNormalize ? "image/jpeg" : mimeType;

  // --- STAGE 1: FULL-IMAGE BOOK DETECTION ---
  onProgress?.({
    type: "progress",
    stage: "stage1",
    message: `Stage 1/3: Scanning full bookshelf image (${width}x${height}px) row-by-row...`,
  });

  const stage1Start = Date.now();
  const stage1Detections = await generateStructuredJson<RawDetectedBookItem[]>({
    stageName: "Stage 1 Book Identification",
    systemInstruction: BOOK_IDENTIFICATION_SYSTEM_INSTRUCTION,
    promptText: buildBookIdentificationPrompt(),
    imagePart: {
      mimeType: stage1Mime,
      base64Data: stage1Base64,
    },
    responseSchema: BOOK_IDENTIFICATION_RESPONSE_SCHEMA,
    stageConfig: GEMINI_CONFIG.identification,
    validator: (parsed) => validateIdentificationResponse(parsed, "s1"),
    diagnostics,
  });
  diagnostics.recordStageDuration("stage1", Date.now() - stage1Start);

  const stage1Uncertain = stage1Detections.filter(
    (d) => d.confidenceLevel === "uncertain"
  ).length;

  onProgress?.({
    type: "progress",
    stage: "stage1",
    message: `Stage 1 complete: Identified ${stage1Detections.length} visible spines (${stage1Uncertain} uncertain).`,
    detail: {
      stage1Count: stage1Detections.length,
      uncertainCount: stage1Uncertain,
    },
  });

  // --- STAGE 2: SECONDARY HIGH-RES OVERLAPPING REGION VERIFICATION ---
  const stage2Start = Date.now();
  const regionPlans = planOverlappingRegions(
    width,
    height,
    stage1Detections,
    SCANNER_CONFIG.secondaryScan
  );

  let regionsAnalyzed = 0;
  let verificationIncomplete = false;
  let verificationWarning: string | undefined;
  const regionalOutputs: RegionalDetectionsInput[] = [];

  if (regionPlans.length > 0) {
    onProgress?.({
      type: "progress",
      stage: "stage2",
      message: `Stage 2/3: Inspecting ${regionPlans.length} overlapping high-resolution shelf regions for missed spines...`,
      detail: { plannedRegions: regionPlans.length },
    });

    try {
      const settled = await runWithConcurrency(
        regionPlans,
        SCANNER_CONFIG.secondaryScan.concurrency,
        async (plan, index) => {
          const cropped = await extractHighResRegionBase64(
            workingBuffer,
            plan,
            SCANNER_CONFIG.secondaryScan
          );

          const detections = await generateStructuredJson<RawDetectedBookItem[]>({
            stageName: `Stage 2 Verification (${plan.regionId})`,
            systemInstruction: BOOK_VERIFICATION_SYSTEM_INSTRUCTION,
            promptText: buildBookVerificationPrompt({
              regionId: plan.regionId,
              regionLabel: plan.regionLabel,
              normalizedBounds: plan.normalizedBounds,
            }),
            imagePart: {
              mimeType: cropped.mimeType,
              base64Data: cropped.base64Data,
            },
            responseSchema: BOOK_VERIFICATION_RESPONSE_SCHEMA,
            stageConfig: GEMINI_CONFIG.verification,
            validator: (parsed) => validateVerificationResponse(parsed, plan.regionId),
            diagnostics,
          });

          onProgress?.({
            type: "progress",
            stage: "stage2",
            message: `Verified ${plan.regionLabel} (${index + 1}/${regionPlans.length}): ${detections.length} spines transcribed.`,
          });

          return {
            regionId: plan.regionId,
            regionLabel: plan.regionLabel,
            normalizedBounds: plan.normalizedBounds,
            detections,
          };
        }
      );

      let failedRegions = 0;
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          regionsAnalyzed++;
          regionalOutputs.push(outcome.value);
        } else {
          failedRegions++;
        }
      }

      if (failedRegions > 0) {
        verificationIncomplete = true;
        verificationWarning =
          regionsAnalyzed > 0
            ? `Secondary regional verification completed ${regionsAnalyzed} of ${regionPlans.length} regions; initial detections were preserved.`
            : "Secondary high-resolution verification could not complete; showing verified Stage 1 detections.";
      }
    } catch {
      verificationIncomplete = true;
      verificationWarning =
        "Secondary high-resolution verification encountered an error; initial full-image detections were preserved.";
    }
  } else {
    onProgress?.({
      type: "progress",
      stage: "stage2",
      message:
        "Stage 2/3: Full-resolution image already clear and compact—skipping extra regional crops.",
    });
  }

  const reconciled = reconcileDetections(stage1Detections, regionalOutputs);
  diagnostics.recordStageDuration("stage2", Date.now() - stage2Start);

  const finalUncertainCount = reconciled.books.filter(
    (b) => b.confidenceLevel === "uncertain"
  ).length;

  diagnostics.setDetectionMetrics({
    stage1DetectedCount: stage1Detections.length,
    regionsAnalyzed,
    stage2RecoveredCount: reconciled.stage2RecoveredCount,
    stage2UpgradedCount: reconciled.stage2UpgradedCount,
    duplicatesReconciled: reconciled.duplicatesReconciled,
    uncertainCount: finalUncertainCount,
    finalBookCount: reconciled.books.length,
    verificationIncomplete,
  });

  if (regionPlans.length > 0) {
    onProgress?.({
      type: "progress",
      stage: "stage2",
      message: verificationIncomplete
        ? `Stage 2 finished with partial verification: ${reconciled.books.length} total books (${reconciled.stage2RecoveredCount} recovered).`
        : `Stage 2 complete: ${reconciled.books.length} finalized books (${reconciled.stage2RecoveredCount} newly recovered, ${reconciled.stage2UpgradedCount} upgraded).`,
    });
  }

  return {
    books: reconciled.books,
    imageDimensions: { width, height },
    stage1DetectedCount: stage1Detections.length,
    regionsAnalyzed,
    stage2RecoveredCount: reconciled.stage2RecoveredCount,
    stage2UpgradedCount: reconciled.stage2UpgradedCount,
    duplicatesReconciled: reconciled.duplicatesReconciled,
    uncertainCount: finalUncertainCount,
    verificationIncomplete,
    verificationWarning,
  };
}
