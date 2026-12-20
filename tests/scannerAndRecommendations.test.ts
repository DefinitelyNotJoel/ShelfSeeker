import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { finalizeDetections } from "../server/services/bookshelfScanner";
import { GeminiTruncationError } from "../server/services/geminiService";
import { generateRecommendationsForInventory } from "../server/services/recommendationService";
import type { DetectedBook, RawDetectedBookItem } from "../server/types";

describe("Stage 1 Bookshelf Detection Finalization", () => {
  it("deduplicates same-spot duplicate glitches and preserves the higher-confidence reading", () => {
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
        shelfLocation: "Top shelf, 2nd from left",
        boundingBox: { ymin: 0.11, xmin: 0.47, ymax: 0.45, xmax: 0.53 },
      },
      {
        detectionId: "s1-r1-p2-dup",
        title: "Snow Crash",
        author: "Neal Stephenson",
        rawSpineText: "SNOW CRASH NEAL STEPHENSON",
        confidenceLevel: "confirmed",
        confidenceScore: 0.93,
        shelfRow: 1,
        positionInRow: 2,
        shelfLocation: "Top shelf, 2nd from left",
        boundingBox: { ymin: 0.11, xmin: 0.47, ymax: 0.45, xmax: 0.53 },
      },
    ];

    const outcome = finalizeDetections(stage1);

    assert.equal(outcome.books.length, 2);
    assert.equal(outcome.duplicatesReconciled, 1);

    const snowCrash = outcome.books.find((b) => b.title === "Snow Crash");
    assert.ok(snowCrash, "Higher-confidence Snow Crash reading should be retained");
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

    const outcome = finalizeDetections(stage1);
    assert.equal(
      outcome.books.length,
      2,
      "Both physical bookstore copies of Dune at separate positions must be preserved"
    );
    assert.notEqual(outcome.books[0].detectionId, outcome.books[1].detectionId);
  });
});

describe("Stage 2 Parallel Batched Personalized Recommendations & Truncation Resilience", () => {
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

  it("processes large inventories in parallel batches, splits truncated batches automatically, and preserves exact inventory count", async () => {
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
        if (batch.length === 4 && batch[0].detectionId === "book-1") {
          throw new GeminiTruncationError("Simulated MAX_TOKENS truncation", "MAX_TOKENS");
        }
        return batch.map((b) => ({
          detectionId: b.detectionId,
          genre: "Sci-Fi",
          synopsis: `Synopsis for ${b.title}`,
          recommendationScore: 6,
          recommendationReason: `Good fit for ${b.title}.`,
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

    const book2 = outcome.books.find((b) => b.detectionId === "book-2")!;
    assert.equal(book2.alreadyRead, true);
    assert.equal(book2.matchedHistoryRating, 5);

    const book3 = outcome.books.find((b) => b.detectionId === "book-3")!;
    assert.equal(book3.alreadyRead, false, "Deterministic matcher must prevent false alreadyRead flags");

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
