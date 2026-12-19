import { describe, it } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  planOverlappingRegions,
  projectCropBoxToFullImage,
  reconcileDetections,
} from "../server/services/bookshelfScanner";
import { GeminiTruncationError } from "../server/services/geminiService";
import { generateRecommendationsForInventory } from "../server/services/recommendationService";
import type { DetectedBook, RawDetectedBookItem } from "../server/types";

describe("Stage 1 & Stage 2 Bookshelf Detection Reconciliation", () => {
  it("deduplicates overlapping regional detections of the same physical book and upgrades uncertain readings", () => {
    const stage1: RawDetectedBookItem[] = [
      {
        detectionId: "s1-r1-p1",
        title: "Neuromancer",
        author: "William Gibson",
        rawSpineText: "NEUROMANCER WILLIAM GIBSON",
        confidenceLevel: "confirmed",
        confidenceScore: 0.94,
        shelfRow: 1,
        positionInRow: 1,
        shelfLocation: "Top shelf, 1st from left",
        boundingBox: { ymin: 0.1, xmin: 0.05, ymax: 0.45, xmax: 0.12 },
      },
      {
        detectionId: "s1-r1-p2",
        title: "Snow Cr",
        author: "",
        rawSpineText: "SNOW CR...",
        confidenceLevel: "uncertain",
        confidenceScore: 0.52,
        shelfRow: 1,
        positionInRow: 2,
        shelfLocation: "Top shelf, center-left boundary",
        // Positioned right inside the overlap zone between Left crop (0..0.56) and Right crop (0.44..1.0)
        boundingBox: { ymin: 0.11, xmin: 0.47, ymax: 0.45, xmax: 0.53 },
      },
    ];

    // Left crop covers xmin [0.0, 0.56], ymin [0.0, 1.0]
    // Snow Crash at global [0.47..0.53] corresponds to local xmin [0.47/0.56 = 0.839 .. 0.53/0.56 = 0.946]
    const leftRegion = {
      regionId: "reg1",
      regionLabel: "Left shelf region",
      normalizedBounds: { ymin: 0, xmin: 0, ymax: 1, xmax: 0.56 },
      detections: [
        {
          detectionId: "reg1-r1-p1",
          title: "Neuromancer",
          author: "William Gibson",
          rawSpineText: "NEUROMANCER WILLIAM GIBSON",
          confidenceLevel: "confirmed" as const,
          confidenceScore: 0.96,
          shelfRow: 1,
          positionInRow: 1,
          shelfLocation: "Left region, 1st book",
          boundingBox: { ymin: 0.1, xmin: 0.089, ymax: 0.45, xmax: 0.214 },
        },
        {
          detectionId: "reg1-r1-p2",
          title: "Snow Crash",
          author: "Neal Stephenson",
          rawSpineText: "SNOW CRASH NEAL STEPHENSON",
          confidenceLevel: "confirmed" as const,
          confidenceScore: 0.93,
          shelfRow: 1,
          positionInRow: 2,
          shelfLocation: "Left region, near right edge",
          boundingBox: { ymin: 0.11, xmin: 0.839, ymax: 0.45, xmax: 0.946 },
        },
      ],
    };

    // Right crop covers xmin [0.44, 1.0], ymin [0.0, 1.0]
    // Snow Crash at global [0.47..0.53] ALSO appears in Right crop at local [(0.47-0.44)/0.56=0.054 .. (0.53-0.44)/0.56=0.161],
    // PLUS a newly recovered narrow spine ("Permutation City") missed in Stage 1 at global [0.80..0.84]!
    const rightRegion = {
      regionId: "reg2",
      regionLabel: "Right shelf region",
      normalizedBounds: { ymin: 0, xmin: 0.44, ymax: 1, xmax: 1 },
      detections: [
        {
          detectionId: "reg2-r1-p1",
          title: "Snow Crash",
          author: "Neal Stephenson",
          rawSpineText: "SNOW CRASH NEAL STEPHENSON",
          confidenceLevel: "confirmed" as const,
          confidenceScore: 0.91,
          shelfRow: 1,
          positionInRow: 1,
          shelfLocation: "Right region, near left edge",
          boundingBox: { ymin: 0.11, xmin: 0.054, ymax: 0.45, xmax: 0.161 },
        },
        {
          detectionId: "reg2-r1-p2",
          title: "Permutation City",
          author: "Greg Egan",
          rawSpineText: "PERMUTATION CITY GREG EGAN",
          confidenceLevel: "confirmed" as const,
          confidenceScore: 0.89,
          shelfRow: 1,
          positionInRow: 2,
          shelfLocation: "Right region, 2nd book",
          boundingBox: { ymin: 0.12, xmin: 0.643, ymax: 0.45, xmax: 0.714 },
        },
      ],
    };

    const outcome = reconcileDetections(stage1, [leftRegion, rightRegion]);

    assert.equal(outcome.books.length, 3, "Should produce exactly 3 unique physical books");
    assert.equal(outcome.stage2RecoveredCount, 1, "Should recover Permutation City");
    assert.equal(outcome.stage2UpgradedCount, 1, "Should upgrade uncertain 'Snow Cr' to 'Snow Crash'");
    assert.ok(outcome.duplicatesReconciled >= 2, "Should reconcile overlapping boundary duplicates");

    const snowCrash = outcome.books.find((b) => b.title === "Snow Crash");
    assert.ok(snowCrash, "Upgraded Snow Crash should exist");
    assert.equal(snowCrash.author, "Neal Stephenson");
    assert.equal(snowCrash.confidenceLevel, "confirmed");
  });

  it("preserves legitimate duplicate physical copies of the same book at different shelf positions", () => {
    const stage1: RawDetectedBookItem[] = [
      {
        detectionId: "s1-r1-p1",
        title: "Dune",
        author: "Frank Herbert",
        rawSpineText: "DUNE FRANK HERBERT",
        confidenceLevel: "confirmed",
        confidenceScore: 0.95,
        shelfRow: 1,
        positionInRow: 1,
        shelfLocation: "Top shelf, far left",
        boundingBox: { ymin: 0.08, xmin: 0.06, ymax: 0.42, xmax: 0.12 },
      },
      {
        detectionId: "s1-r1-p6",
        title: "Dune",
        author: "Frank Herbert",
        rawSpineText: "DUNE FRANK HERBERT",
        confidenceLevel: "confirmed",
        confidenceScore: 0.93,
        shelfRow: 1,
        positionInRow: 6,
        shelfLocation: "Top shelf, far right bookstore stack",
        boundingBox: { ymin: 0.08, xmin: 0.78, ymax: 0.42, xmax: 0.85 },
      },
    ];

    const outcome = reconcileDetections(stage1, []);
    assert.equal(
      outcome.books.length,
      2,
      "Both physical bookstore copies of Dune at separate positions must be preserved"
    );
    assert.notEqual(outcome.books[0].detectionId, outcome.books[1].detectionId);
  });

  it("never discards Stage 1 books when Stage 2 fails to recognize them", () => {
    const stage1: RawDetectedBookItem[] = [
      {
        detectionId: "s1-r1-p1",
        title: "Meditations",
        author: "Marcus Aurelius",
        rawSpineText: "MEDITATIONS",
        confidenceLevel: "confirmed",
        confidenceScore: 0.9,
        shelfRow: 1,
        positionInRow: 1,
        shelfLocation: "Top shelf, left",
        boundingBox: { ymin: 0.1, xmin: 0.1, ymax: 0.4, xmax: 0.16 },
      },
    ];

    // Stage 2 returns 0 detections in that region
    const outcome = reconcileDetections(stage1, [
      {
        regionId: "reg1",
        regionLabel: "Left region",
        normalizedBounds: { ymin: 0, xmin: 0, ymax: 1, xmax: 0.6 },
        detections: [],
      },
    ]);

    assert.equal(outcome.books.length, 1);
    assert.equal(outcome.books[0].title, "Meditations");
  });

  it("plans overlapping crop regions within image dimensions and projects coordinates accurately", async () => {
    const plans = planOverlappingRegions(2400, 1800, [], {
      enabled: true,
      strategy: "always",
      minImageDimensionForTiling: 900,
      denseShelfBookThreshold: 10,
      uncertainDetectionThreshold: 2,
      maxAdditionalRequests: 4,
      concurrency: 2,
      overlapRatio: 0.22,
      maxCropDimensionPx: 2200,
      cropJpegQuality: 92,
    });

    assert.equal(plans.length, 4);
    // Verify horizontal overlap between top-left (plans[0]) and top-right (plans[1])
    assert.ok(
      plans[0].normalizedBounds.xmax > plans[1].normalizedBounds.xmin,
      "Horizontal regions must overlap so boundary spines are not split"
    );
    // Verify vertical overlap between top-left (plans[0]) and bottom-left (plans[2])
    assert.ok(
      plans[0].normalizedBounds.ymax > plans[2].normalizedBounds.ymin,
      "Vertical regions must overlap"
    );

    const projected = projectCropBoxToFullImage(
      { ymin: 0.5, xmin: 0.5, ymax: 1.0, xmax: 1.0 },
      { ymin: 0.2, xmin: 0.4, ymax: 0.8, xmax: 1.0 }
    );
    assert.deepEqual(projected, {
      ymin: 0.5,
      xmin: 0.7,
      ymax: 0.8,
      xmax: 1.0,
    });

    // Verify Sharp native crop extraction works cleanly in this Node runtime
    const syntheticShelf = await sharp({
      create: {
        width: 2400,
        height: 1800,
        channels: 3,
        background: { r: 20, g: 30, b: 45 },
      },
    })
      .jpeg({ quality: 92 })
      .toBuffer();

    const croppedRegion = await sharp(syntheticShelf)
      .extract(plans[0].pixelExtract)
      .jpeg({ quality: 92 })
      .toBuffer();
    const croppedMeta = await sharp(croppedRegion).metadata();
    assert.equal(croppedMeta.width, plans[0].pixelExtract.width);
    assert.equal(croppedMeta.height, plans[0].pixelExtract.height);
  });
});

describe("Stage 3 Batched Personalized Recommendations & Truncation Resilience", () => {
  function createSampleInventory(count: number): DetectedBook[] {
    return Array.from({ length: count }, (_, idx) => ({
      detectionId: `book-${idx + 1}`,
      title: `Book Title ${idx + 1}`,
      author: `Author ${idx + 1}`,
      rawSpineText: `BOOK TITLE ${idx + 1}`,
      confidenceLevel: "confirmed",
      confidenceScore: 0.9,
      shelfRow: 1,
      positionInRow: idx + 1,
      shelfLocation: `Row 1, book ${idx + 1}`,
      orientation: "vertical",
      sourcePass: "stage1",
    }));
  }

  it("processes large inventories in batches, splits truncated batches automatically, and preserves exact inventory count", async () => {
    const inventory = createSampleInventory(9);
    let callCount = 0;

    const outcome = await generateRecommendationsForInventory({
      detectedBooks: inventory,
      batchSizeOverride: 4,
      preferences: {
        favoriteGenres: ["Sci-Fi"],
        readingHistory: [
          {
            title: "Book Title 2",
            author: "Author 2",
            shelf: "read",
            source: "goodreads-sync",
            userRating: 5,
          },
          {
            title: "Book Title 5",
            author: "Author 5",
            shelf: "to-read",
            source: "goodreads-csv",
          },
        ],
      },
      customBatchExecutor: async (batch) => {
        callCount++;
        // Simulate truncation when batch has 4 items on the first batch, succeeding once split into 2+2!
        if (batch.length === 4 && batch[0].detectionId === "book-1") {
          throw new GeminiTruncationError("Simulated MAX_TOKENS truncation", "MAX_TOKENS");
        }
        return batch.map((b) => ({
          detectionId: b.detectionId,
          genre: "Sci-Fi",
          synopsis: `Synopsis for ${b.title}`,
          recommendationScore: 6,
          recommendationReason: `Good fit for ${b.title}.`,
          // Deliberately try to lie about Book Title 3 being alreadyRead to test deterministic guard!
          alreadyRead: b.detectionId === "book-3" ? true : b.deterministicAlreadyRead,
        }));
      },
    });

    assert.equal(
      outcome.books.length,
      inventory.length,
      "Returned book count must strictly match finalized detection inventory"
    );
    assert.equal(outcome.recommendationsGenerated, 9);
    assert.equal(outcome.recommendationsUnavailable, 0);
    assert.ok(callCount >= 4, "Truncated batch of 4 should split into sub-batches and succeed");

    // Deterministic read match check
    const book2 = outcome.books.find((b) => b.detectionId === "book-2")!;
    assert.equal(book2.alreadyRead, true);
    assert.equal(book2.matchedHistoryRating, 5);

    // Deterministic unread protection check (LLM falsely returned alreadyRead=true for book-3)
    const book3 = outcome.books.find((b) => b.detectionId === "book-3")!;
    assert.equal(book3.alreadyRead, false, "Deterministic matcher must prevent false alreadyRead flags");

    // To-Read shelf boost & highlight check
    const book5 = outcome.books.find((b) => b.detectionId === "book-5")!;
    assert.equal(book5.alreadyRead, false, "To-Read book must never be marked alreadyRead");
    assert.equal(book5.onToReadList, true);
    assert.ok(book5.recommendationScore >= 8, "To-Read book should receive a positive score boost");
    assert.match(book5.recommendationReason, /To-Read/i);
  });

  it("retains every identified book and marks recommendationAvailable=false when a batch fails or omits an ID", async () => {
    const inventory = createSampleInventory(5);

    const outcome = await generateRecommendationsForInventory({
      detectedBooks: inventory,
      batchSizeOverride: 3,
      customBatchExecutor: async (batch) => {
        // First batch omits book-2; second batch fails completely
        if (batch.some((b) => b.detectionId === "book-4" || b.detectionId === "book-5")) {
          throw new Error("Upstream network outage");
        }
        return batch
          .filter((b) => b.detectionId !== "book-2")
          .map((b) => ({
            detectionId: b.detectionId,
            genre: "History",
            synopsis: "Detailed synopsis.",
            recommendationScore: 8,
            recommendationReason: "Matches your preferences.",
            alreadyRead: false,
          }));
      },
    });

    assert.equal(outcome.books.length, 5, "Must retain all 5 detected books even on batch failure");
    assert.equal(outcome.recommendationsGenerated, 2);
    assert.equal(outcome.recommendationsUnavailable, 3);
    assert.equal(outcome.partialRecommendations, true);

    const omittedBook = outcome.books.find((b) => b.detectionId === "book-2")!;
    assert.equal(omittedBook.recommendationAvailable, false);
    assert.equal(omittedBook.title, "Book Title 2");

    const failedBatchBook = outcome.books.find((b) => b.detectionId === "book-5")!;
    assert.equal(failedBatchBook.recommendationAvailable, false);
  });
});
