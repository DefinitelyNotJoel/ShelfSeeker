import type { RecommendationPromptTasteContext } from "../prompts/bookRecommendation";
import type {
  DetectedBook,
  DeterministicMatchResult,
  ReadingHistoryEntry,
  UserReadingPreferencesInput,
} from "../types";

const EDITION_NOISE_PATTERNS = [
  /\((?:paperback|hardcover|hardback|mass market paperback|kindle edition|audible audio|audiobook|board book|library binding|spiral-bound|ebook|large print|illustrated|unabridged|abridged|reprint|revised edition|expanded edition|anniversary edition|deluxe edition|collector'?s edition|penguin classics|modern library|vintage international|bantam spectra|tor essentials|oxford world'?s classics)[^)]*\)/gi,
  /\[(?:paperback|hardcover|illustrated|unabridged|reprint|edition)[^\]]*\]/gi,
];

// Detects series parentheticals like "(Dune, #1)" or "(The Stormlight Archive #2)" or "(Book 3)"
const SERIES_TRAILING_PAREN_REGEX =
  /\s*\(([^()]+?,\s*#\d+(?:\.\d+)?|[^()]+?\s+#\d+(?:\.\d+)?|(?:book|vol\.?|volume|part)\s+\d+)\)\s*$/i;

const SEQUEL_OR_VOLUME_TOKEN_REGEX =
  /\b(?:book|vol|volume|part|episode|tome)\s*(?:\d+|[ivxlcdm]+)\b|#\d+/gi;

export interface ParsedWorkIdentity {
  fullNormalizedTitle: string;
  coreMainTitle: string;
  subtitle: string;
  seriesDescriptor: string;
  volumeMarkers: string[];
}

function basicNormalize(str: string): string {
  return str
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripLeadingArticle(norm: string): string {
  return norm.replace(/^(?:the|a|an)\s+/i, "").trim();
}

export function parseWorkTitle(rawTitle: string): ParsedWorkIdentity {
  let working = (rawTitle || "").trim();

  for (const pattern of EDITION_NOISE_PATTERNS) {
    working = working.replace(pattern, " ");
  }

  let seriesDescriptor = "";
  const seriesMatch = working.match(SERIES_TRAILING_PAREN_REGEX);
  if (seriesMatch) {
    seriesDescriptor = basicNormalize(seriesMatch[1]);
    working = working.slice(0, seriesMatch.index).trim();
  }

  const volumeMatches = working.match(SEQUEL_OR_VOLUME_TOKEN_REGEX) || [];
  const volumeMarkers = volumeMatches.map((m) => basicNormalize(m));

  // Split main title vs subtitle on colon or spaced dash
  const subtitleSplit = working.split(/\s*[:—–]\s*|\s+-\s+/);
  const mainRaw = subtitleSplit[0] || working;
  const subRaw = subtitleSplit.slice(1).join(" ");

  const fullNormalizedTitle = stripLeadingArticle(basicNormalize(working));
  const coreMainTitle = stripLeadingArticle(basicNormalize(mainRaw));
  const subtitle = stripLeadingArticle(basicNormalize(subRaw));

  return {
    fullNormalizedTitle,
    coreMainTitle,
    subtitle,
    seriesDescriptor,
    volumeMarkers,
  };
}

export function normalizeAuthorName(rawAuthor?: string): {
  full: string;
  lastName: string;
  firstInitial: string;
} {
  if (!rawAuthor) return { full: "", lastName: "", firstInitial: "" };
  let cleaned = rawAuthor.trim();

  // Handle "Last, First" format occasionally present in exports
  if (cleaned.includes(",")) {
    const parts = cleaned.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 2) {
      cleaned = `${parts[1]} ${parts[0]}`;
    }
  }

  // Remove role suffixes like "(Goodreads Author)", "(Translator)", "(Editor)"
  cleaned = cleaned.replace(/\([^)]*\)/g, " ");

  const norm = basicNormalize(cleaned);
  if (!norm) return { full: "", lastName: "", firstInitial: "" };

  const tokens = norm.split(" ").filter(Boolean);
  // Strip jr/sr/iii suffixes when picking surname
  while (
    tokens.length > 1 &&
    ["jr", "sr", "ii", "iii", "iv", "md", "phd"].includes(
      tokens[tokens.length - 1]
    )
  ) {
    tokens.pop();
  }

  const lastName = tokens[tokens.length - 1] || "";
  const firstInitial = tokens[0]?.[0] || "";
  return {
    full: tokens.join(" "),
    lastName,
    firstInitial,
  };
}

/**
 * Strict author match for reading history verification.
 * Returns:
 * - "match": Both authors are present and refer to the same author.
 * - "missing": One or both records lack an author name.
 * - "mismatch": Both records have authors and they are different people.
 */
export function compareAuthorsStrict(
  detectedAuthor?: string,
  historyAuthor?: string
): "match" | "missing" | "mismatch" {
  const det = normalizeAuthorName(detectedAuthor);
  const hist = normalizeAuthorName(historyAuthor);

  if (!det.full || !hist.full) {
    return "missing";
  }

  if (det.full === hist.full) {
    return "match";
  }

  // Surname must match and first initial must match (handles "F. Herbert" vs "Frank Herbert", "J.R.R. Tolkien" vs "J R R Tolkien")
  if (
    det.lastName.length >= 2 &&
    det.lastName === hist.lastName &&
    det.firstInitial &&
    det.firstInitial === hist.firstInitial
  ) {
    return "match";
  }

  // Multi-author string containment (e.g. "Neil Gaiman" vs "Terry Pratchett and Neil Gaiman")
  if (
    (det.full.length >= 6 && hist.full.includes(det.full)) ||
    (hist.full.length >= 6 && det.full.includes(hist.full))
  ) {
    return "match";
  }

  return "mismatch";
}

function haveConflictingVolumeMarkers(
  a: ParsedWorkIdentity,
  b: ParsedWorkIdentity
): boolean {
  if (a.volumeMarkers.length === 0 && b.volumeMarkers.length === 0) {
    return false;
  }
  if (a.volumeMarkers.length !== b.volumeMarkers.length) {
    return true;
  }
  return a.volumeMarkers.some((marker, i) => marker !== b.volumeMarkers[i]);
}

/**
 * Evaluates whether a single detected book matches a single reading history entry.
 * Priority:
 * 1. Exact Goodreads book ID match
 * 2. Normalized title + normalized author match
 * 3. High-confidence alternate edition of the same work (matching author + exact core title when one side includes a subtitle)
 * 4. Legacy/unreadable-author exact full title match (strict exact title only, no conflicting subtitles/volumes)
 */
export function evaluateSingleWorkMatch(
  detected: {
    title: string;
    author?: string;
    goodreadsBookId?: string;
  },
  entry: ReadingHistoryEntry
):
  | "goodreads_id"
  | "title_author"
  | "alternate_edition"
  | "title_only_legacy"
  | "none" {
  // 1. Goodreads Book ID match
  if (
    detected.goodreadsBookId &&
    entry.goodreadsBookId &&
    detected.goodreadsBookId.trim() === entry.goodreadsBookId.trim()
  ) {
    return "goodreads_id";
  }

  const detTitle = parseWorkTitle(detected.title);
  const histTitle = parseWorkTitle(entry.title);

  if (!detTitle.coreMainTitle || !histTitle.coreMainTitle) {
    return "none";
  }

  if (haveConflictingVolumeMarkers(detTitle, histTitle)) {
    return "none";
  }

  const authorStatus = compareAuthorsStrict(detected.author, entry.author);
  if (authorStatus === "mismatch") {
    return "none";
  }

  // 2. Normalized full title + verified author match
  if (
    authorStatus === "match" &&
    detTitle.fullNormalizedTitle === histTitle.fullNormalizedTitle
  ) {
    return "title_author";
  }

  // 3. High-confidence alternate edition of the same work:
  // Verified same author + identical core main title BEFORE subtitle, AND at least one side has no conflicting distinct subtitle
  // (e.g., spine says "Sapiens" while Goodreads says "Sapiens: A Brief History of Humankind").
  // Notice: "Dune" vs "Dune Messiah" has coreMainTitle "dune" vs "dune messiah" -> does NOT match!
  // Notice: "The Fellowship of the Ring" vs "The Two Towers" -> does NOT match!
  if (
    authorStatus === "match" &&
    detTitle.coreMainTitle.length >= 3 &&
    detTitle.coreMainTitle === histTitle.coreMainTitle
  ) {
    const oneHasNoSubtitle = !detTitle.subtitle || !histTitle.subtitle;
    const subtitlesEquivalent =
      detTitle.subtitle &&
      histTitle.subtitle &&
      (detTitle.subtitle.includes(histTitle.subtitle) ||
        histTitle.subtitle.includes(detTitle.subtitle));

    if (oneHasNoSubtitle || subtitlesEquivalent) {
      return "alternate_edition";
    }
  }

  // 4. Missing author on either the spine OCR or a legacy title-only manual entry:
  // Only match when the full normalized title matches identically (or core title matches when Goodreads added a colon subtitle and title is distinctive >= 4 chars).
  if (authorStatus === "missing") {
    if (
      detTitle.fullNormalizedTitle.length >= 3 &&
      detTitle.fullNormalizedTitle === histTitle.fullNormalizedTitle
    ) {
      return "title_only_legacy";
    }
    if (
      !entry.author &&
      detTitle.coreMainTitle.length >= 6 &&
      detTitle.coreMainTitle === histTitle.coreMainTitle &&
      (!detTitle.subtitle || !histTitle.subtitle)
    ) {
      return "title_only_legacy";
    }
  }

  return "none";
}

/**
 * Consolidates structured readingHistory entries and legacy string[] readBooks into a normalized list.
 */
export function normalizeReadingHistoryInput(
  preferences?: UserReadingPreferencesInput
): ReadingHistoryEntry[] {
  if (!preferences) return [];

  const consolidated: ReadingHistoryEntry[] = [];
  const seenKeys = new Set<string>();

  const makeKey = (e: ReadingHistoryEntry) => {
    if (e.goodreadsBookId) return `id:${e.goodreadsBookId.trim()}:${e.shelf}`;
    const t = parseWorkTitle(e.title).fullNormalizedTitle;
    const a = normalizeAuthorName(e.author).full;
    return `ta:${t}|${a}|${e.shelf}`;
  };

  if (Array.isArray(preferences.readingHistory)) {
    for (const item of preferences.readingHistory) {
      if (!item || typeof item.title !== "string" || !item.title.trim()) continue;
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

      const normalizedEntry: ReadingHistoryEntry = {
        title: item.title.trim(),
        author: item.author?.trim() || undefined,
        goodreadsBookId: item.goodreadsBookId?.trim() || undefined,
        userRating,
        shelf,
        source,
      };
      const key = makeKey(normalizedEntry);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        consolidated.push(normalizedEntry);
      }
    }
  }

  // Merge any legacy string[] readBooks not already represented on the "read" shelf
  if (Array.isArray(preferences.readBooks)) {
    for (const rawTitle of preferences.readBooks) {
      if (typeof rawTitle !== "string" || !rawTitle.trim()) continue;
      const normTitle = parseWorkTitle(rawTitle).fullNormalizedTitle;
      const alreadyCovered = consolidated.some(
        (existing) =>
          existing.shelf === "read" &&
          parseWorkTitle(existing.title).fullNormalizedTitle === normTitle
      );
      if (!alreadyCovered) {
        const entry: ReadingHistoryEntry = {
          title: rawTitle.trim(),
          shelf: "read",
          source: "manual",
        };
        const key = makeKey(entry);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          consolidated.push(entry);
        }
      }
    }
  }

  return consolidated;
}

const MATCH_PRIORITY: Record<DeterministicMatchResult["matchBasis"], number> = {
  goodreads_id: 4,
  title_author: 3,
  alternate_edition: 2,
  title_only_legacy: 1,
  none: 0,
};

export function matchDetectedBookToHistory(
  book: Pick<DetectedBook, "title" | "author">,
  history: ReadingHistoryEntry[]
): DeterministicMatchResult {
  let bestReadMatch: {
    basis: DeterministicMatchResult["matchBasis"];
    entry: ReadingHistoryEntry;
  } | null = null;
  let onToReadList = false;
  let currentlyReading = false;
  let fallbackShelfEntry: ReadingHistoryEntry | undefined;

  for (const entry of history) {
    const basis = evaluateSingleWorkMatch(book, entry);
    if (basis === "none") continue;

    if (entry.shelf === "read") {
      if (
        !bestReadMatch ||
        MATCH_PRIORITY[basis] > MATCH_PRIORITY[bestReadMatch.basis]
      ) {
        bestReadMatch = { basis, entry };
      }
    } else if (entry.shelf === "to-read") {
      onToReadList = true;
      if (!fallbackShelfEntry) fallbackShelfEntry = entry;
    } else if (entry.shelf === "currently-reading") {
      currentlyReading = true;
      if (!fallbackShelfEntry) fallbackShelfEntry = entry;
    }
  }

  if (bestReadMatch) {
    return {
      alreadyRead: true,
      // Completed books are never simultaneously treated as unread To-Read targets
      onToReadList: false,
      currentlyReading: false,
      matchBasis: bestReadMatch.basis,
      matchedEntry: bestReadMatch.entry,
    };
  }

  return {
    alreadyRead: false,
    onToReadList,
    currentlyReading,
    matchBasis: "none",
    matchedEntry: fallbackShelfEntry,
  };
}

/**
 * Builds compact, high-signal taste context for Stage 3 recommendations from Goodreads ratings and history,
 * prioritizing authors/series that actually appear on the scanned shelf plus representative rated books.
 */
export function buildRecommendationTasteContext(
  detectedBooks: DetectedBook[],
  history: ReadingHistoryEntry[],
  preferences?: UserReadingPreferencesInput
): RecommendationPromptTasteContext {
  const readEntries = history.filter((e) => e.shelf === "read");

  const loved = readEntries
    .filter((e) => (e.userRating ?? 0) >= 4)
    .sort((a, b) => (b.userRating ?? 0) - (a.userRating ?? 0));

  const disliked = readEntries
    .filter((e) => e.userRating === 1 || e.userRating === 2)
    .sort((a, b) => (a.userRating ?? 3) - (b.userRating ?? 3));

  const unratedOrNeutral = readEntries.filter(
    (e) => !e.userRating || e.userRating === 3
  );

  // Identify read history items by the SAME authors or sharing key title tokens with books on the scanned shelf
  // so sequel/series rules ("Do not recommend sequels unless that series appears in the goodreads history") work accurately.
  const shelfAuthorLastNames = new Set(
    detectedBooks
      .map((b) => normalizeAuthorName(b.author).lastName)
      .filter((ln) => ln.length >= 3)
  );
  const shelfTitleKeywords = new Set<string>();
  for (const b of detectedBooks) {
    const words = parseWorkTitle(b.title)
      .coreMainTitle.split(" ")
      .filter((w) => w.length >= 4);
    words.forEach((w) => shelfTitleKeywords.add(w));
  }

  const relevantHistoryContext: string[] = [];
  for (const entry of readEntries) {
    const authorLast = normalizeAuthorName(entry.author).lastName;
    const entryWords = parseWorkTitle(entry.title).coreMainTitle.split(" ");
    const authorMatchesShelf = authorLast && shelfAuthorLastNames.has(authorLast);
    const titleWordMatchesShelf = entryWords.some((w) =>
      shelfTitleKeywords.has(w)
    );

    if (authorMatchesShelf || titleWordMatchesShelf) {
      const label = entry.author
        ? `${entry.title} by ${entry.author}${
            entry.userRating ? ` (${entry.userRating}/5 stars)` : ""
          }`
        : entry.title;
      relevantHistoryContext.push(label);
      if (relevantHistoryContext.length >= 80) break;
    }
  }

  return {
    favoriteGenres: preferences?.favoriteGenres?.length
      ? preferences.favoriteGenres
      : [],
    customNotes: preferences?.notes?.trim() || "None specified",
    lovedBooksSample: loved.slice(0, 45).map((e) => ({
      title: e.title,
      author: e.author,
      rating: e.userRating!,
    })),
    dislikedBooksSample: disliked.slice(0, 30).map((e) => ({
      title: e.title,
      author: e.author,
      rating: e.userRating!,
    })),
    unratedReadBooksSample: unratedOrNeutral.slice(0, 40).map((e) => ({
      title: e.title,
      author: e.author,
    })),
    readSeriesOrAuthorsContext: relevantHistoryContext,
  };
}
