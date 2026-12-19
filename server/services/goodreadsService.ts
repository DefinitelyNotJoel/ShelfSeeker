import crypto from "crypto";
import * as cheerio from "cheerio";
import { SCANNER_CONFIG, type GoodreadsScraperConfig } from "../config/scannerConfig";
import type { GoodreadsSyncResult, ReadingHistoryEntry } from "../types";
import { logGoodreadsSyncDiagnostics } from "./diagnostics";
import { normalizeAuthorName, parseWorkTitle } from "./readingHistoryMatcher";

const ALLOWED_GOODREADS_HOSTS = new Set(["goodreads.com", "www.goodreads.com"]);
const VALID_PROFILE_ID_REGEX = /^(\d+(?:-[a-zA-Z0-9._-]+)?)$/;

const RATING_TEXT_MAP: Record<string, number> = {
  "it was amazing": 5,
  "really liked it": 4,
  "liked it": 3,
  "it was ok": 2,
  "did not like it": 1,
};

export type HtmlPageFetcher = (url: string, timeoutMs: number) => Promise<{
  ok: boolean;
  status: number;
  url: string;
  html: string;
}>;

export interface ParsedGoodreadsPage {
  books: ReadingHistoryEntry[];
  hasBooksTable: boolean;
  hasNextPage: boolean;
  isPrivateOrBlocked: boolean;
  blockReason?: string;
  pageSignature: string;
}

/**
 * Validates and normalizes either a Goodreads profile ID (e.g. "81796531-joel-sinofsky" or "81796531")
 * or a full Goodreads URL (e.g. "https://www.goodreads.com/review/list/81796531-joel-sinofsky?shelf=read").
 * Rejects non-Goodreads domains and malformed inputs to prevent arbitrary outbound requests.
 */
export function normalizeGoodreadsIdentifier(rawInput: string): string {
  const trimmed = (rawInput || "").trim();
  if (!trimmed) {
    throw new Error("Please enter a Goodreads profile ID or Goodreads profile URL.");
  }

  // Direct profile ID format: "81796531" or "81796531-joel-sinofsky"
  if (VALID_PROFILE_ID_REGEX.test(trimmed)) {
    return trimmed;
  }

  // Handle bare domain URLs like "www.goodreads.com/user/show/12345-jane"
  const urlCandidate =
    trimmed.startsWith("http://") || trimmed.startsWith("https://")
      ? trimmed
      : trimmed.startsWith("goodreads.com/") ||
        trimmed.startsWith("www.goodreads.com/")
      ? `https://${trimmed}`
      : null;

  if (!urlCandidate) {
    throw new Error(
      "Invalid Goodreads identifier. Enter a numeric/slug profile ID (e.g. '81796531-joel-sinofsky') or a valid goodreads.com profile URL."
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlCandidate);
  } catch {
    throw new Error("Invalid Goodreads URL format.");
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error("Goodreads URL must use https://.");
  }

  const host = parsedUrl.hostname.toLowerCase();
  if (!ALLOWED_GOODREADS_HOSTS.has(host)) {
    throw new Error("URL must belong to goodreads.com.");
  }

  // Match /review/list/<id> or /user/show/<id>
  const pathMatch = parsedUrl.pathname.match(
    /\/(?:review\/list|user\/show)\/(\d+(?:-[a-zA-Z0-9._-]+)?)/i
  );
  if (pathMatch && VALID_PROFILE_ID_REGEX.test(pathMatch[1])) {
    return pathMatch[1];
  }

  // Also check query parameter id if present on legacy review URLs
  const queryId = parsedUrl.searchParams.get("id");
  if (queryId && VALID_PROFILE_ID_REGEX.test(queryId.trim())) {
    return queryId.trim();
  }

  throw new Error(
    "Could not extract a Goodreads user ID from that URL. Use a Goodreads profile or review list URL containing your numeric profile ID."
  );
}

export function extractNumericGoodreadsUserId(normalizedUserId: string): string {
  const match = normalizedUserId.match(/^(\d+)/);
  if (!match) {
    throw new Error("Goodreads user ID must begin with a numeric ID.");
  }
  return match[1];
}

export function buildGoodreadsReviewListUrl(
  normalizedUserId: string,
  page: number,
  perPage: number
): string {
  // Always construct from hardcoded official origin so user input never controls host or protocol
  const safeId = encodeURIComponent(normalizedUserId);
  return `https://www.goodreads.com/review/list/${safeId}?shelf=read&per_page=${perPage}&page=${page}`;
}

export function buildGoodreadsWidgetUrl(params: {
  numericUserId: string;
  sort: "date_added" | "title" | "author" | "rating";
  order: "a" | "d";
  widgetId: string;
  numBooks?: number;
}): string {
  const safeNumericId = encodeURIComponent(params.numericUserId);
  const numBooks = params.numBooks ?? 100;
  return `https://www.goodreads.com/review/custom_widget/${safeNumericId}.Read?shelf=read&num_books=${numBooks}&sort=${encodeURIComponent(
    params.sort
  )}&order=${encodeURIComponent(params.order)}&show_rating=1&widget_id=${encodeURIComponent(
    params.widgetId
  )}`;
}

export function isAwsWafChallengeResponse(status: number, body: string): boolean {
  if (status === 202) return true;
  return (
    body.includes("awsWafCookieDomainList") ||
    body.includes("window.gokuProps") ||
    body.includes("awswaf.com/challenge")
  );
}

function cleanWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function extractBookIdFromCoverUrl(coverSrc?: string): string | undefined {
  if (!coverSrc) return undefined;
  const match = coverSrc.match(/\/books\/\d+[a-z]?\/(\d+)/i);
  return match ? match[1] : undefined;
}

export interface ParsedWidgetResult {
  books: ReadingHistoryEntry[];
  isValidWidget: boolean;
  isInvalidOrPrivate: boolean;
  errorReason?: string;
}

/**
 * Parses Goodreads' official embeddable custom_widget JavaScript payload into structured ReadingHistoryEntry items.
 */
export function parseGoodreadsWidgetScript(jsPayload: string): ParsedWidgetResult {
  const startMarker = "var widget_code = '";
  const startIdx = jsPayload.indexOf(startMarker);
  if (startIdx === -1) {
    return {
      books: [],
      isValidWidget: false,
      isInvalidOrPrivate: false,
      errorReason: "Goodreads public widget payload was not recognized.",
    };
  }

  const contentStart = startIdx + startMarker.length;
  const endIdx = jsPayload.indexOf("'\n  var widget_div", contentStart);
  const altEndIdx =
    endIdx !== -1 ? endIdx : jsPayload.lastIndexOf("'");
  const escapedHtml =
    altEndIdx > contentStart
      ? jsPayload.slice(contentStart, altEndIdx)
      : jsPayload.slice(contentStart);

  const html = escapedHtml
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\//g, "/");

  const lower = html.toLowerCase();
  if (
    lower.includes("widget is not correct") ||
    lower.includes("profile is private") ||
    lower.includes("is set to private")
  ) {
    return {
      books: [],
      isValidWidget: false,
      isInvalidOrPrivate: true,
      errorReason:
        "This Goodreads profile was not found or is set to private. Make your 'read' shelf public or import your Goodreads CSV export below.",
    };
  }

  const $ = cheerio.load(html);
  const hasContainer = $("[class^='gr_custom_container_']").length > 0;
  const bookNodes = $("[class^='gr_custom_each_container_']");

  if (!hasContainer && bookNodes.length === 0) {
    return {
      books: [],
      isValidWidget: false,
      isInvalidOrPrivate: false,
      errorReason:
        "Goodreads public shelf widget did not contain a valid shelf container.",
    };
  }

  const books: ReadingHistoryEntry[] = [];
  bookNodes.each((_, el) => {
    const titleAnchor = $(el).find("[class^='gr_custom_title_'] a").first();
    const coverAnchor = $(el)
      .find("[class^='gr_custom_book_container_'] a")
      .first();
    const title = cleanWhitespace(
      titleAnchor.text() || coverAnchor.attr("title") || ""
    );
    if (!title) return;

    const authorAnchor = $(el).find("[class^='gr_custom_author_'] a").first();
    const author = cleanWhitespace(authorAnchor.text().replace(/\*+$/, ""));

    const coverSrc = $(el)
      .find("[class^='gr_custom_book_container_'] img")
      .first()
      .attr("src");
    const goodreadsBookId = extractBookIdFromCoverUrl(coverSrc);

    // Personal rating: widget renders 5 star images.
    // Books personally rated by the user display integer 1..5 '_active.' star icons with no '50pct' half-star fallback.
    // Unrated books display community average with '50pct' or 0 active stars; leave those unrated (undefined).
    const starSrcs = $(el)
      .find("[class^='gr_custom_rating_'] img")
      .map((_, img) => $(img).attr("src") || "")
      .get();
    const hasHalfStar = starSrcs.some(
      (src) => src.includes("50pct") || src.includes("half")
    );
    const activeStars = starSrcs.filter((src) =>
      src.includes("_active.")
    ).length;
    const userRating =
      !hasHalfStar && activeStars >= 1 && activeStars <= 5
        ? activeStars
        : undefined;

    books.push({
      title,
      author: author || undefined,
      goodreadsBookId,
      userRating,
      shelf: "read",
      source: "goodreads-sync",
    });
  });

  return {
    books,
    isValidWidget: true,
    isInvalidOrPrivate: false,
  };
}

function extractPersonalRating(
  $: cheerio.CheerioAPI,
  row: Parameters<cheerio.CheerioAPI>[0]
): number | undefined {
  const ratingCell = $(row).find("td.field.rating");
  if (ratingCell.length === 0) return undefined;

  // 1. Check explicit data-rating attribute when present
  const dataRatingAttr =
    ratingCell.find("[data-rating]").attr("data-rating") ||
    ratingCell.attr("data-rating");
  if (dataRatingAttr) {
    const num = Number.parseInt(dataRatingAttr, 10);
    if (num >= 1 && num <= 5) return num;
    if (num === 0) return undefined;
  }

  // 2. Check filled star spans (Goodreads renders 5 staticStar spans, with class "p10" on earned stars)
  const filledStars = ratingCell.find("span.staticStar.p10").length;
  if (filledStars >= 1 && filledStars <= 5) {
    return filledStars;
  }

  // 3. Check staticStars title text (e.g. "really liked it", "it was amazing")
  const starTitle = (
    ratingCell.find(".staticStars").attr("title") ||
    ratingCell.find(".value").text() ||
    ""
  )
    .toLowerCase()
    .trim();

  for (const [phrase, score] of Object.entries(RATING_TEXT_MAP)) {
    if (starTitle.includes(phrase)) {
      return score;
    }
  }

  return undefined;
}

function extractGoodreadsBookId(href?: string, fallbackAttr?: string): string | undefined {
  if (fallbackAttr && /^\d+$/.test(fallbackAttr.trim())) {
    return fallbackAttr.trim();
  }
  if (!href) return undefined;
  const match = href.match(/\/book\/show\/(\d+)/);
  return match ? match[1] : undefined;
}

/**
 * Parses a single Goodreads HTML review list page into structured ReadingHistoryEntry objects.
 */
export function parseGoodreadsReviewPageHtml(html: string): ParsedGoodreadsPage {
  const $ = cheerio.load(html);

  const bodyTextLower = cleanWhitespace($("body").text()).toLowerCase();
  const hasPrivateBanner =
    $("#privateProfile").length > 0 ||
    bodyTextLower.includes("this profile is private") ||
    bodyTextLower.includes("profile is set to private") ||
    bodyTextLower.includes("has set their profile to private");

  const isSignInGate =
    $("form[name='sign_in']").length > 0 && $("#books").length === 0;

  if (hasPrivateBanner) {
    return {
      books: [],
      hasBooksTable: false,
      hasNextPage: false,
      isPrivateOrBlocked: true,
      blockReason:
        "This Goodreads profile is private. Make your Goodreads 'read' shelf public or import your Goodreads CSV export below.",
      pageSignature: "private",
    };
  }

  if (isSignInGate) {
    return {
      books: [],
      hasBooksTable: false,
      hasNextPage: false,
      isPrivateOrBlocked: true,
      blockReason:
        "Goodreads required sign-in to view this shelf. Please verify the profile is public or use Goodreads CSV import.",
      pageSignature: "signin_gate",
    };
  }

  const booksTable = $("table#books, #booksBody");
  const rows = $("tr.bookalike, table#books tbody tr.review");
  const hasBooksTable =
    booksTable.length > 0 ||
    rows.length > 0 ||
    bodyTextLower.includes("no matching items") ||
    $("#noBooksMessage").length > 0;

  const books: ReadingHistoryEntry[] = [];
  const signatureParts: string[] = [];

  rows.each((_, rowEl) => {
    const titleAnchor = $(rowEl).find("td.field.title .value a").first();
    const fallbackTitleAnchor =
      titleAnchor.length > 0
        ? titleAnchor
        : $(rowEl).find("td.field.title a").first();

    if (fallbackTitleAnchor.length === 0) return;

    // Extract clean title: Goodreads often embeds <span class="darkGreyText">(Series, #1)</span> inside the anchor.
    // Preserving or cleanly extracting text via Cheerio decodes all HTML entities (&amp;, &#39;, etc.) automatically.
    const clonedTitle = fallbackTitleAnchor.clone();
    const seriesSpanText = cleanWhitespace(
      clonedTitle.find("span.darkGreyText").text()
    );
    clonedTitle.find("span.darkGreyText").remove();

    let mainTitle = cleanWhitespace(clonedTitle.text());
    if (!mainTitle) {
      mainTitle = cleanWhitespace(
        fallbackTitleAnchor.attr("title") || fallbackTitleAnchor.text()
      );
    }
    if (!mainTitle) return;

    // Keep series parenthetical attached cleanly if mainTitle alone would collide (e.g., comic volumes),
    // or keep clean mainTitle while avoiding double parentheses.
    let finalTitle = mainTitle;
    if (
      seriesSpanText &&
      !mainTitle.includes(seriesSpanText) &&
      /\b(?:vol\.?|volume|book|part)\s*\d+/i.test(mainTitle) === false &&
      /^#\d+$/.test(seriesSpanText.replace(/[()]/g, "").trim())
    ) {
      finalTitle = `${mainTitle} ${seriesSpanText}`;
    }

    const authorAnchor = $(rowEl).find("td.field.author .value a").first();
    let author = cleanWhitespace(
      authorAnchor.length > 0
        ? authorAnchor.text()
        : $(rowEl).find("td.field.author .value").text()
    );
    // Strip trailing '*' Goodreads Author marker
    author = cleanWhitespace(author.replace(/\*+$/, ""));

    // Normalize "Last, First" into "First Last" when Goodreads review table formats surname-first
    if (author.includes(",")) {
      const parts = author
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length === 2) {
        author = `${parts[1]} ${parts[0]}`;
      }
    }

    const href = fallbackTitleAnchor.attr("href");
    const tooltipId = $(rowEl)
      .find("[data-resource-id]")
      .first()
      .attr("data-resource-id");
    const goodreadsBookId = extractGoodreadsBookId(href, tooltipId);
    const userRating = extractPersonalRating($, rowEl);

    books.push({
      title: finalTitle,
      author: author || undefined,
      goodreadsBookId,
      userRating,
      shelf: "read",
      source: "goodreads-sync",
    });

    signatureParts.push(
      goodreadsBookId || `${finalTitle.toLowerCase()}|${author.toLowerCase()}`
    );
  });

  // Detect active Next Page pagination link
  const nextLink = $("a.next_page, a[rel='next']").first();
  const hasNextPage =
    nextLink.length > 0 &&
    !nextLink.hasClass("disabled") &&
    Boolean(nextLink.attr("href"));

  return {
    books,
    hasBooksTable,
    hasNextPage,
    isPrivateOrBlocked: false,
    pageSignature: signatureParts.join("::"),
  };
}

export function deduplicateReadingEntries(
  entries: ReadingHistoryEntry[]
): { deduplicated: ReadingHistoryEntry[]; duplicatesRemoved: number } {
  const result: ReadingHistoryEntry[] = [];
  const seenIds = new Map<string, ReadingHistoryEntry>();
  const seenTitleAuthors = new Map<string, ReadingHistoryEntry>();
  let duplicatesRemoved = 0;

  for (const entry of entries) {
    const idKey = entry.goodreadsBookId
      ? `${entry.goodreadsBookId.trim()}::${entry.shelf}`
      : null;
    const parsedTitle = parseWorkTitle(entry.title);
    const normAuthor = normalizeAuthorName(entry.author).full;
    // Include seriesDescriptor when author & title match ONLY if they have the same title, so distinct books never merge
    const taKey = `${parsedTitle.fullNormalizedTitle}::${parsedTitle.seriesDescriptor}::${normAuthor}::${entry.shelf}`;

    if (idKey && seenIds.has(idKey)) {
      duplicatesRemoved++;
      const existing = seenIds.get(idKey)!;
      if (!existing.userRating && entry.userRating) {
        existing.userRating = entry.userRating;
      }
      if (!existing.author && entry.author) {
        existing.author = entry.author;
      }
      continue;
    }

    if (seenTitleAuthors.has(taKey)) {
      const existing = seenTitleAuthors.get(taKey)!;
      // Only treat as duplicate if they don't carry two DIFFERENT explicit Goodreads work/book IDs,
      // OR if they are alternate editions of the exact same title+author on the read shelf.
      duplicatesRemoved++;
      if (!existing.goodreadsBookId && entry.goodreadsBookId) {
        existing.goodreadsBookId = entry.goodreadsBookId;
      }
      if (!existing.userRating && entry.userRating) {
        existing.userRating = entry.userRating;
      }
      continue;
    }

    const copy: ReadingHistoryEntry = { ...entry };
    result.push(copy);
    if (idKey) seenIds.set(idKey, copy);
    seenTitleAuthors.set(taKey, copy);
  }

  return { deduplicated: result, duplicatesRemoved };
}

const defaultHtmlFetcher: HtmlPageFetcher = async (url, timeoutMs) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    const html = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      url: response.url,
      html,
    };
  } finally {
    clearTimeout(timer);
  }
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Synchronizes a user's complete publicly accessible Goodreads "read" shelf across paginated pages.
 * NEVER returns hardcoded or fabricated fallback books on failure.
 */
export async function syncGoodreadsReadShelf(params: {
  userIdOrUrl: string;
  configOverride?: Partial<GoodreadsScraperConfig>;
  fetcher?: HtmlPageFetcher;
}): Promise<GoodreadsSyncResult> {
  const startedAt = Date.now();
  const syncId = `gr_${crypto.randomUUID().slice(0, 10)}`;
  const cfg: GoodreadsScraperConfig = {
    ...SCANNER_CONFIG.goodreads,
    ...params.configOverride,
  };
  const fetcher = params.fetcher ?? defaultHtmlFetcher;

  let normalizedUserId: string;
  try {
    normalizedUserId = normalizeGoodreadsIdentifier(params.userIdOrUrl);
  } catch (validationErr) {
    const message =
      validationErr instanceof Error
        ? validationErr.message
        : "Invalid Goodreads profile identifier.";
    logGoodreadsSyncDiagnostics({
      syncId,
      pagesRetrieved: 0,
      booksImported: 0,
      duplicatesRemoved: 0,
      completeness: "failed",
      durationMs: Date.now() - startedAt,
    });
    return {
      status: "failed",
      statusLabel: "Failed synchronization",
      normalizedUserId: "",
      books: [],
      pagesRetrieved: 0,
      booksImported: 0,
      duplicatesRemoved: 0,
      message,
      error: message,
    };
  }

  const collectedBooks: ReadingHistoryEntry[] = [];
  const seenPageSignatures = new Set<string>();
  let pagesRetrieved = 0;
  let partialWarning: string | undefined;

  for (let page = 1; page <= cfg.maxPages; page++) {
    if (page > 1 && cfg.pageDelayMs > 0) {
      await sleep(cfg.pageDelayMs);
    }

    const pageUrl = buildGoodreadsReviewListUrl(
      normalizedUserId,
      page,
      cfg.perPage
    );

    let response: Awaited<ReturnType<HtmlPageFetcher>>;
    try {
      response = await fetcher(pageUrl, cfg.requestTimeoutMs);
    } catch (networkErr) {
      const reason =
        networkErr instanceof Error
          ? networkErr.message
          : "Network request to Goodreads failed.";

      if (pagesRetrieved > 0 && collectedBooks.length > 0) {
        partialWarning = `Retrieved ${pagesRetrieved} ${
          pagesRetrieved === 1 ? "page" : "pages"
        } before connection interrupted (${reason}).`;
        break;
      }

      logGoodreadsSyncDiagnostics({
        syncId,
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        completeness: "failed",
        durationMs: Date.now() - startedAt,
      });
      return {
        status: "failed",
        statusLabel: "Failed synchronization",
        normalizedUserId,
        books: [],
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        message: `Could not reach Goodreads (${reason}). Existing reading history was preserved.`,
        error: reason,
      };
    }

    if (!response.ok) {
      const statusMsg =
        response.status === 404
          ? `Goodreads profile '${normalizedUserId}' was not found (HTTP 404).`
          : response.status === 429 || response.status === 503
          ? `Goodreads temporarily rate-limited requests (HTTP ${response.status}). Try again shortly or import your Goodreads CSV.`
          : response.status === 401 || response.status === 403
          ? `Goodreads shelf is restricted or private (HTTP ${response.status}). Make your profile public or import your Goodreads CSV.`
          : `Goodreads returned HTTP ${response.status}.`;

      if (pagesRetrieved > 0 && collectedBooks.length > 0) {
        partialWarning = `${statusMsg} Imported books from the first ${pagesRetrieved} ${
          pagesRetrieved === 1 ? "page" : "pages"
        }.`;
        break;
      }

      logGoodreadsSyncDiagnostics({
        syncId,
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        completeness: "failed",
        durationMs: Date.now() - startedAt,
      });
      return {
        status: "failed",
        statusLabel: "Failed synchronization",
        normalizedUserId,
        books: [],
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        message: `${statusMsg} Existing reading history was preserved.`,
        error: statusMsg,
      };
    }

    // If Goodreads' HTML review list responds with an AWS WAF JavaScript challenge,
    // use Goodreads' official public shelf widget endpoint instead of attempting to bypass WAF.
    if (isAwsWafChallengeResponse(response.status, response.html)) {
      if (pagesRetrieved === 0) {
        return syncViaOfficialPublicWidget({
          syncId,
          startedAt,
          normalizedUserId,
          cfg,
          fetcher,
        });
      }
      partialWarning = `Goodreads paused direct page loading after ${pagesRetrieved} ${
        pagesRetrieved === 1 ? "page" : "pages"
      }.`;
      break;
    }

    const parsed = parseGoodreadsReviewPageHtml(response.html);

    if (parsed.isPrivateOrBlocked) {
      const reason =
        parsed.blockReason ||
        "Goodreads shelf could not be accessed publicly.";
      if (pagesRetrieved > 0 && collectedBooks.length > 0) {
        partialWarning = reason;
        break;
      }
      logGoodreadsSyncDiagnostics({
        syncId,
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        completeness: "failed",
        durationMs: Date.now() - startedAt,
      });
      return {
        status: "failed",
        statusLabel: "Failed synchronization",
        normalizedUserId,
        books: [],
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        message: reason,
        error: reason,
      };
    }

    if (!parsed.hasBooksTable && parsed.books.length === 0) {
      const reason =
        "Unexpected Goodreads page structure—could not locate a public book list. You can import a Goodreads CSV export instead.";
      if (pagesRetrieved > 0 && collectedBooks.length > 0) {
        partialWarning = reason;
        break;
      }
      logGoodreadsSyncDiagnostics({
        syncId,
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        completeness: "failed",
        durationMs: Date.now() - startedAt,
      });
      return {
        status: "failed",
        statusLabel: "Failed synchronization",
        normalizedUserId,
        books: [],
        pagesRetrieved,
        booksImported: 0,
        duplicatesRemoved: 0,
        message: reason,
        error: reason,
      };
    }

    // Detect repeated page content to prevent infinite pagination loops
    if (parsed.books.length > 0 && seenPageSignatures.has(parsed.pageSignature)) {
      break;
    }

    pagesRetrieved++;
    if (parsed.pageSignature) {
      seenPageSignatures.add(parsed.pageSignature);
    }

    if (parsed.books.length === 0) {
      // Reached end of shelf (or shelf has 0 read books)
      break;
    }

    collectedBooks.push(...parsed.books);

    if (!parsed.hasNextPage) {
      break;
    }

    if (page === cfg.maxPages && parsed.hasNextPage) {
      partialWarning = `Reached maximum safety limit of ${cfg.maxPages} pages (${collectedBooks.length} books). Import a Goodreads CSV for larger libraries.`;
    }
  }

  const { deduplicated, duplicatesRemoved } =
    deduplicateReadingEntries(collectedBooks);

  if (deduplicated.length === 0) {
    logGoodreadsSyncDiagnostics({
      syncId,
      pagesRetrieved,
      booksImported: 0,
      duplicatesRemoved,
      completeness: "empty",
      durationMs: Date.now() - startedAt,
    });
    return {
      status: "empty",
      statusLabel: "No reading history available",
      normalizedUserId,
      books: [],
      pagesRetrieved,
      booksImported: 0,
      duplicatesRemoved,
      message: `Connected to Goodreads profile '${normalizedUserId}', but no books were found on the public 'read' shelf.`,
    };
  }

  if (partialWarning) {
    logGoodreadsSyncDiagnostics({
      syncId,
      pagesRetrieved,
      booksImported: deduplicated.length,
      duplicatesRemoved,
      completeness: "partial",
      durationMs: Date.now() - startedAt,
    });
    return {
      status: "partial",
      statusLabel: "Partial synchronization",
      normalizedUserId,
      books: deduplicated,
      pagesRetrieved,
      booksImported: deduplicated.length,
      duplicatesRemoved,
      message: `Partial synchronization: imported ${deduplicated.length} read ${
        deduplicated.length === 1 ? "book" : "books"
      } across ${pagesRetrieved} ${
        pagesRetrieved === 1 ? "page" : "pages"
      }. ${partialWarning}`,
    };
  }

  logGoodreadsSyncDiagnostics({
    syncId,
    pagesRetrieved,
    booksImported: deduplicated.length,
    duplicatesRemoved,
    completeness: "complete",
    durationMs: Date.now() - startedAt,
  });

  return {
    status: "success",
    statusLabel: "Successful synchronization",
    normalizedUserId,
    books: deduplicated,
    pagesRetrieved,
    booksImported: deduplicated.length,
    duplicatesRemoved,
    message: `Successful synchronization: imported ${deduplicated.length} read ${
      deduplicated.length === 1 ? "book" : "books"
    } across ${pagesRetrieved} ${pagesRetrieved === 1 ? "page" : "pages"}.`,
  };
}

function entryFingerprint(entry: ReadingHistoryEntry): string {
  if (entry.goodreadsBookId) return `id:${entry.goodreadsBookId}`;
  return `ta:${parseWorkTitle(entry.title).fullNormalizedTitle}|${
    normalizeAuthorName(entry.author).full
  }`;
}

async function syncViaOfficialPublicWidget(params: {
  syncId: string;
  startedAt: number;
  normalizedUserId: string;
  cfg: GoodreadsScraperConfig;
  fetcher: HtmlPageFetcher;
}): Promise<GoodreadsSyncResult> {
  const { syncId, startedAt, normalizedUserId, cfg, fetcher } = params;
  const numericUserId = extractNumericGoodreadsUserId(normalizedUserId);

  const collected: ReadingHistoryEntry[] = [];
  let slicesFetched = 0;

  const fetchWidgetSlice = async (
    sort: "date_added" | "title" | "author" | "rating",
    order: "a" | "d",
    widgetId: string
  ) => {
    const url = buildGoodreadsWidgetUrl({
      numericUserId,
      sort,
      order,
      widgetId,
      numBooks: 100,
    });
    const res = await fetcher(url, cfg.requestTimeoutMs);
    if (!res.ok) {
      throw new Error(`Goodreads widget returned HTTP ${res.status}.`);
    }
    const parsed = parseGoodreadsWidgetScript(res.html);
    if (parsed.isInvalidOrPrivate || !parsed.isValidWidget) {
      throw new Error(
        parsed.errorReason ||
          "Goodreads profile is private or unavailable via public shelf widget."
      );
    }
    slicesFetched++;
    return parsed.books;
  };

  // Slice 1: Most recently added (up to 100)
  let newestBooks: ReadingHistoryEntry[];
  try {
    newestBooks = await fetchWidgetSlice("date_added", "d", "ss_date_d");
  } catch (err) {
    const reason =
      err instanceof Error
        ? err.message
        : "Goodreads public shelf synchronization failed.";
    logGoodreadsSyncDiagnostics({
      syncId,
      pagesRetrieved: slicesFetched,
      booksImported: 0,
      duplicatesRemoved: 0,
      completeness: "failed",
      durationMs: Date.now() - startedAt,
    });
    return {
      status: "failed",
      statusLabel: "Failed synchronization",
      normalizedUserId,
      books: [],
      pagesRetrieved: slicesFetched,
      booksImported: 0,
      duplicatesRemoved: 0,
      message: `${reason} Existing reading history was preserved.`,
      error: reason,
    };
  }

  if (newestBooks.length === 0) {
    logGoodreadsSyncDiagnostics({
      syncId,
      pagesRetrieved: slicesFetched,
      booksImported: 0,
      duplicatesRemoved: 0,
      completeness: "empty",
      durationMs: Date.now() - startedAt,
    });
    return {
      status: "empty",
      statusLabel: "No reading history available",
      normalizedUserId,
      books: [],
      pagesRetrieved: slicesFetched,
      booksImported: 0,
      duplicatesRemoved: 0,
      message: `Connected to Goodreads profile '${normalizedUserId}', but no books were found on the public 'read' shelf.`,
    };
  }

  collected.push(...newestBooks);

  // If fewer than 100 books returned, the entire shelf was captured in a single slice.
  let isComplete = newestBooks.length < 100;
  let partialNote: string | undefined;

  if (!isComplete) {
    await sleep(cfg.pageDelayMs);
    try {
      // Slice 2: Oldest added (up to 100). If newest-100 and oldest-100 overlap, the union is mathematically 100% complete!
      const oldestBooks = await fetchWidgetSlice("date_added", "a", "ss_date_a");
      const newestSet = new Set(newestBooks.map(entryFingerprint));
      const overlapCount = oldestBooks.filter((b) =>
        newestSet.has(entryFingerprint(b))
      ).length;

      collected.push(...oldestBooks);

      if (oldestBooks.length < 100 || overlapCount > 0) {
        isComplete = true;
      } else {
        // Library exceeds 200 read books: fetch additional complementary sort views to maximize coverage,
        // and honestly report Partial synchronization so the user knows CSV import can load the rest.
        const extraSlices: Array<{
          sort: "title" | "author" | "rating";
          order: "a" | "d";
          id: string;
        }> = [
          { sort: "title", order: "a", id: "ss_title_a" },
          { sort: "title", order: "d", id: "ss_title_d" },
          { sort: "author", order: "a", id: "ss_author_a" },
          { sort: "author", order: "d", id: "ss_author_d" },
          { sort: "rating", order: "d", id: "ss_rating_d" },
          { sort: "rating", order: "a", id: "ss_rating_a" },
        ];

        for (const slice of extraSlices) {
          await sleep(cfg.pageDelayMs);
          try {
            const sliceBooks = await fetchWidgetSlice(
              slice.sort,
              slice.order,
              slice.id
            );
            collected.push(...sliceBooks);
          } catch {
            break;
          }
        }

        partialNote =
          "Your Goodreads shelf has more than 200 books. For 100% complete history (plus To-Read shelf), import your Goodreads CSV export below.";
      }
    } catch {
      partialNote =
        "Retrieved the 100 most recent read books before Goodreads paused additional requests. Import a Goodreads CSV export for full library coverage.";
    }
  }

  const { deduplicated, duplicatesRemoved } =
    deduplicateReadingEntries(collected);

  if (!isComplete) {
    logGoodreadsSyncDiagnostics({
      syncId,
      pagesRetrieved: slicesFetched,
      booksImported: deduplicated.length,
      duplicatesRemoved,
      completeness: "partial",
      durationMs: Date.now() - startedAt,
    });
    return {
      status: "partial",
      statusLabel: "Partial synchronization",
      normalizedUserId,
      books: deduplicated,
      pagesRetrieved: slicesFetched,
      booksImported: deduplicated.length,
      duplicatesRemoved,
      message: `Partial synchronization: imported ${deduplicated.length} read ${
        deduplicated.length === 1 ? "book" : "books"
      }. ${partialNote || ""}`.trim(),
    };
  }

  logGoodreadsSyncDiagnostics({
    syncId,
    pagesRetrieved: slicesFetched,
    booksImported: deduplicated.length,
    duplicatesRemoved,
    completeness: "complete",
    durationMs: Date.now() - startedAt,
  });

  return {
    status: "success",
    statusLabel: "Successful synchronization",
    normalizedUserId,
    books: deduplicated,
    pagesRetrieved: slicesFetched,
    booksImported: deduplicated.length,
    duplicatesRemoved,
    message: `Successful synchronization: imported ${deduplicated.length} read ${
      deduplicated.length === 1 ? "book" : "books"
    } from your public Goodreads shelf.`,
  };
}

