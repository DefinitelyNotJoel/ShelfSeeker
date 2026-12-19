import type { ReadingPreferences } from "../types";
import type { StructuredReadingBook } from "./goodreadsCsv";

const DEFAULT_PREFERENCES: ReadingPreferences = {
  goodreadsUserId: "81796531-joel-sinofsky",
  favoriteGenres: [
    "Sci-Fi",
    "Computer Science",
    "Philosophy",
    "Non-Fiction",
    "History",
  ],
  readBooks: [],
  readingHistory: [],
  notes:
    "I am seeking an engaging book with good characterization and am not picky about the genre. Do not recommend sequels unless that series appears in the goodreads history.",
};

function normalizeWorkDedupeKey(title: string, author?: string): string {
  const cleanTitle = title
    .toLowerCase()
    .replace(/\([^)]*#\d+[^)]*\)\s*$/i, "")
    .replace(/^(?:the|a|an)\s+/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const cleanAuthor = (author || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return `${cleanTitle}|${cleanAuthor}`;
}

function normalizeTitleOnlyKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/\([^)]*#\d+[^)]*\)\s*$/i, "")
    .replace(/^(?:the|a|an)\s+/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function deriveLegacyReadBooksStrings(
  readingHistory: StructuredReadingBook[]
): string[] {
  const titles: string[] = [];
  const seen = new Set<string>();
  for (const item of readingHistory) {
    if (item.shelf !== "read") continue;
    const t = item.title.trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      titles.push(t);
    }
  }
  return titles;
}

/**
 * Safely migrates legacy stored preferences (including string[] readBooks without structured readingHistory)
 * into the structured ReadingPreferences format without any data loss.
 */
export function migrateStoredPreferences(
  rawParsed: unknown
): { preferences: ReadingPreferences; didMigrate: boolean } {
  if (!rawParsed || typeof rawParsed !== "object") {
    return {
      preferences: { ...DEFAULT_PREFERENCES },
      didMigrate: false,
    };
  }

  const obj = rawParsed as Record<string, unknown>;
  let didMigrate = false;

  const goodreadsUserId =
    typeof obj.goodreadsUserId === "string"
      ? obj.goodreadsUserId
      : DEFAULT_PREFERENCES.goodreadsUserId;

  const favoriteGenres = Array.isArray(obj.favoriteGenres)
    ? obj.favoriteGenres.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : DEFAULT_PREFERENCES.favoriteGenres;

  const notes =
    typeof obj.notes === "string" ? obj.notes : DEFAULT_PREFERENCES.notes;

  const structuredList: StructuredReadingBook[] = [];
  const seenIds = new Set<string>();
  const seenTitleAuthors = new Set<string>();
  const seenReadTitles = new Set<string>();

  const registerEntry = (entry: StructuredReadingBook) => {
    const idKey = entry.goodreadsBookId
      ? `${entry.goodreadsBookId}::${entry.shelf}`
      : null;
    const taKey = `${normalizeWorkDedupeKey(entry.title, entry.author)}::${entry.shelf}`;
    if (idKey && seenIds.has(idKey)) return;
    if (seenTitleAuthors.has(taKey)) return;

    if (idKey) seenIds.add(idKey);
    seenTitleAuthors.add(taKey);
    if (entry.shelf === "read") {
      seenReadTitles.add(normalizeTitleOnlyKey(entry.title));
    }
    structuredList.push(entry);
  };

  if (Array.isArray(obj.readingHistory)) {
    for (const rawItem of obj.readingHistory) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      if (typeof item.title !== "string" || !item.title.trim()) continue;

      const shelf =
        item.shelf === "to-read" || item.shelf === "currently-reading"
          ? item.shelf
          : "read";
      const source =
        item.source === "goodreads-sync" || item.source === "goodreads-csv"
          ? item.source
          : "manual";
      const ratingNum = Number(item.userRating);
      const userRating =
        Number.isFinite(ratingNum) && ratingNum >= 1 && ratingNum <= 5
          ? Math.round(ratingNum)
          : undefined;

      registerEntry({
        title: item.title.trim(),
        author:
          typeof item.author === "string" && item.author.trim()
            ? item.author.trim()
            : undefined,
        goodreadsBookId:
          typeof item.goodreadsBookId === "string" && item.goodreadsBookId.trim()
            ? item.goodreadsBookId.trim()
            : undefined,
        userRating,
        shelf,
        source,
      });
    }
  } else if (Array.isArray(obj.readBooks) && obj.readBooks.length > 0) {
    didMigrate = true;
  }

  // Migrate any legacy string[] readBooks entries not already in readingHistory
  if (Array.isArray(obj.readBooks)) {
    for (const legacyEntry of obj.readBooks) {
      if (typeof legacyEntry === "string" && legacyEntry.trim()) {
        const cleanTitle = legacyEntry.trim();
        const titleKey = normalizeTitleOnlyKey(cleanTitle);
        if (!seenReadTitles.has(titleKey)) {
          didMigrate = true;
          registerEntry({
            title: cleanTitle,
            shelf: "read",
            source: "manual",
          });
        }
      } else if (
        legacyEntry &&
        typeof legacyEntry === "object" &&
        typeof (legacyEntry as { title?: unknown }).title === "string"
      ) {
        didMigrate = true;
        const rec = legacyEntry as Record<string, unknown>;
        registerEntry({
          title: String(rec.title).trim(),
          author:
            typeof rec.author === "string" ? rec.author.trim() : undefined,
          shelf: "read",
          source: "manual",
        });
      }
    }
  }

  const readBooks = deriveLegacyReadBooksStrings(structuredList);

  return {
    preferences: {
      goodreadsUserId,
      favoriteGenres,
      readBooks,
      readingHistory: structuredList,
      notes,
    },
    didMigrate,
  };
}

/**
 * Merges newly synchronized Goodreads public read-shelf books with existing user preferences:
 * - On failed or empty sync, NEVER overwrites existing reading history.
 * - Preserves manually added books ("manual") and CSV-imported non-read shelves ("to-read", "currently-reading").
 * - On partial sync, merges newly fetched books without discarding previously synced books from later pages.
 */
export function mergeGoodreadsSyncIntoHistory(params: {
  existingHistory: StructuredReadingBook[];
  incomingBooks: StructuredReadingBook[];
  syncStatus: "success" | "partial" | "empty" | "failed";
}): StructuredReadingBook[] {
  const { existingHistory, incomingBooks, syncStatus } = params;

  if (syncStatus === "failed" || syncStatus === "empty" || incomingBooks.length === 0) {
    return existingHistory;
  }

  // Always keep manual entries and non-read shelves (e.g. CSV to-read / currently-reading)
  const retainedBase = existingHistory.filter((item) => {
    if (item.source === "manual") return true;
    if (item.shelf !== "read") return true;
    if (syncStatus === "partial") return true;
    // On complete success, refresh prior 'goodreads-sync' read entries while keeping CSV-only entries if not duplicated
    return item.source === "goodreads-csv";
  });

  const merged: StructuredReadingBook[] = [];
  const byId = new Map<string, StructuredReadingBook>();
  const byTitleAuthor = new Map<string, StructuredReadingBook>();
  const byTitleOnlyManual = new Map<string, StructuredReadingBook>();

  const addOrUpgrade = (item: StructuredReadingBook) => {
    const idKey = item.goodreadsBookId
      ? `${item.goodreadsBookId}::${item.shelf}`
      : null;
    const taKey = `${normalizeWorkDedupeKey(item.title, item.author)}::${item.shelf}`;
    const titleKey = `${normalizeTitleOnlyKey(item.title)}::${item.shelf}`;

    if (idKey && byId.has(idKey)) {
      const target = byId.get(idKey)!;
      if (!target.userRating && item.userRating) target.userRating = item.userRating;
      if (!target.author && item.author) target.author = item.author;
      return;
    }

    if (byTitleAuthor.has(taKey)) {
      const target = byTitleAuthor.get(taKey)!;
      if (!target.goodreadsBookId && item.goodreadsBookId) {
        target.goodreadsBookId = item.goodreadsBookId;
      }
      if (!target.userRating && item.userRating) target.userRating = item.userRating;
      return;
    }

    // If a manual title-only entry matches a newly synced Goodreads entry with full author/rating, enrich it in place while keeping manual protection
    if (!item.author && byTitleOnlyManual.has(titleKey)) {
      return;
    }
    if (item.author && byTitleOnlyManual.has(titleKey)) {
      const manualEntry = byTitleOnlyManual.get(titleKey)!;
      if (!manualEntry.author) {
        manualEntry.author = item.author;
        if (item.goodreadsBookId) manualEntry.goodreadsBookId = item.goodreadsBookId;
        if (item.userRating && !manualEntry.userRating) {
          manualEntry.userRating = item.userRating;
        }
        if (idKey) byId.set(idKey, manualEntry);
        byTitleAuthor.set(taKey, manualEntry);
        return;
      }
    }

    const copy = { ...item };
    merged.push(copy);
    if (idKey) byId.set(idKey, copy);
    byTitleAuthor.set(taKey, copy);
    if (!copy.author) {
      byTitleOnlyManual.set(titleKey, copy);
    }
  };

  // Add incoming synced books first (so fresh Goodreads ratings/IDs take precedence over stale sync rows),
  // EXCEPT keep manual entries protected
  const manualEntries = retainedBase.filter((e) => e.source === "manual");
  const otherRetained = retainedBase.filter((e) => e.source !== "manual");

  for (const m of manualEntries) addOrUpgrade(m);
  for (const inc of incomingBooks) addOrUpgrade(inc);
  for (const rem of otherRetained) addOrUpgrade(rem);

  return merged;
}

/**
 * Merges a parsed Goodreads CSV export into existing reading history while preserving manually added books.
 */
export function mergeGoodreadsCsvIntoHistory(params: {
  existingHistory: StructuredReadingBook[];
  csvEntries: StructuredReadingBook[];
}): StructuredReadingBook[] {
  const { existingHistory, csvEntries } = params;
  if (csvEntries.length === 0) return existingHistory;

  const manualEntries = existingHistory.filter((e) => e.source === "manual");
  const priorSyncedEntries = existingHistory.filter((e) => e.source !== "manual");

  // Build set of books marked "read" in CSV so stale to-read records for completed books are superseded
  const csvReadTitleAuthors = new Set(
    csvEntries
      .filter((e) => e.shelf === "read")
      .map((e) => normalizeWorkDedupeKey(e.title, e.author))
  );
  const csvReadIds = new Set(
    csvEntries
      .filter((e) => e.shelf === "read" && e.goodreadsBookId)
      .map((e) => e.goodreadsBookId!)
  );

  const merged: StructuredReadingBook[] = [];
  const seenIds = new Map<string, StructuredReadingBook>();
  const seenTitleAuthors = new Map<string, StructuredReadingBook>();
  const seenManualTitleOnly = new Map<string, StructuredReadingBook>();

  const insert = (entry: StructuredReadingBook) => {
    // Skip non-read entries if the user has already completed ("read") the book
    if (entry.shelf !== "read") {
      if (entry.goodreadsBookId && csvReadIds.has(entry.goodreadsBookId)) return;
      if (csvReadTitleAuthors.has(normalizeWorkDedupeKey(entry.title, entry.author))) {
        return;
      }
    }

    const idKey = entry.goodreadsBookId
      ? `${entry.goodreadsBookId}::${entry.shelf}`
      : null;
    const taKey = `${normalizeWorkDedupeKey(entry.title, entry.author)}::${entry.shelf}`;
    const titleOnlyKey = `${normalizeTitleOnlyKey(entry.title)}::${entry.shelf}`;

    if (idKey && seenIds.has(idKey)) {
      const existing = seenIds.get(idKey)!;
      if (entry.userRating) existing.userRating = entry.userRating;
      if (!existing.author && entry.author) existing.author = entry.author;
      return;
    }

    if (seenTitleAuthors.has(taKey)) {
      const existing = seenTitleAuthors.get(taKey)!;
      if (entry.userRating) existing.userRating = entry.userRating;
      if (!existing.goodreadsBookId && entry.goodreadsBookId) {
        existing.goodreadsBookId = entry.goodreadsBookId;
      }
      return;
    }

    if (entry.author && seenManualTitleOnly.has(titleOnlyKey)) {
      const manual = seenManualTitleOnly.get(titleOnlyKey)!;
      if (!manual.author) {
        manual.author = entry.author;
        if (entry.goodreadsBookId) manual.goodreadsBookId = entry.goodreadsBookId;
        if (entry.userRating) manual.userRating = entry.userRating;
        if (idKey) seenIds.set(idKey, manual);
        seenTitleAuthors.set(taKey, manual);
        return;
      }
    }

    const copy = { ...entry };
    merged.push(copy);
    if (idKey) seenIds.set(idKey, copy);
    seenTitleAuthors.set(taKey, copy);
    if (!copy.author) {
      seenManualTitleOnly.set(titleOnlyKey, copy);
    }
  };

  for (const m of manualEntries) insert(m);
  for (const c of csvEntries) insert(c);
  for (const p of priorSyncedEntries) insert(p);

  return merged;
}
