export type ReadingShelfType = "read" | "to-read" | "currently-reading";
export type ReadingEntrySource = "goodreads-sync" | "goodreads-csv" | "manual";

export interface StructuredReadingBook {
  title: string;
  author?: string;
  goodreadsBookId?: string;
  userRating?: number; // 1 to 5 when rated; undefined when unrated
  shelf: ReadingShelfType;
  source: ReadingEntrySource;
}

export interface GoodreadsCsvImportSummary {
  entries: StructuredReadingBook[];
  readCount: number;
  toReadCount: number;
  currentlyReadingCount: number;
  duplicatesSkipped: number;
  skippedInvalidRows: number;
}

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
  "&mdash;": "—",
  "&ndash;": "–",
};

export function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input
    .replace(
      /&(?:amp|lt|gt|quot|apos|nbsp|mdash|ndash|#39);/gi,
      (match) => HTML_ENTITIES[match.toLowerCase()] ?? match
    )
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    });
}

/**
 * RFC-4180 compliant CSV tokenizer supporting quoted fields with embedded commas,
 * escaped double quotes (""), CRLF/LF newlines inside quoted reviews/notes, and UTF-8 BOM.
 */
export function parseCsvRows(csvContent: string): string[][] {
  const cleaned = csvContent.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          currentField += '"';
          i++; // skip escaped quote
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        currentRow.push(currentField);
        currentField = "";
      } else if (ch === "\r") {
        if (next === "\n") {
          i++;
        }
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = "";
      } else if (ch === "\n") {
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = "";
      } else {
        currentField += ch;
      }
    }
  }

  if (inQuotes || currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  // Filter out trailing blank rows
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

function cleanExcelFormulaWrapper(value: string): string {
  // Goodreads CSV exports wrap IDs/ISBNs like ="0441172717"
  const trimmed = value.trim();
  const match = trimmed.match(/^="([^"]*)"$/);
  return match ? match[1].trim() : trimmed;
}

function normalizeBookKey(entry: StructuredReadingBook): string {
  if (entry.goodreadsBookId) {
    return `id:${entry.goodreadsBookId.trim()}::${entry.shelf}`;
  }
  const normTitle = entry.title
    .toLowerCase()
    .replace(/\([^)]*#\d+[^)]*\)\s*$/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const normAuthor = (entry.author || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return `ta:${normTitle}::${normAuthor}::${entry.shelf}`;
}

/**
 * Parses a standard Goodreads library export CSV file into structured reading books,
 * keeping 'read', 'to-read', and 'currently-reading' shelves distinct and discarding private notes/reviews.
 */
export function parseGoodreadsCsv(csvText: string): GoodreadsCsvImportSummary {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) {
    throw new Error(
      "The selected CSV file is empty or missing Goodreads header columns."
    );
  }

  const headerRow = rows[0].map((col) =>
    col.trim().toLowerCase().replace(/\s+/g, " ")
  );

  const findCol = (...names: string[]): number =>
    headerRow.findIndex((h) => names.includes(h));

  const titleIdx = findCol("title");
  const authorIdx = findCol("author", "author l-f");
  const bookIdIdx = findCol("book id", "book_id", "id");
  const myRatingIdx = findCol("my rating", "rating", "user rating");
  const exclusiveShelfIdx = findCol("exclusive shelf", "shelf", "reading status");
  const bookshelvesIdx = findCol("bookshelves");
  const readCountIdx = findCol("read count");
  const dateReadIdx = findCol("date read");

  if (titleIdx === -1) {
    throw new Error(
      "Invalid Goodreads CSV format: missing required 'Title' column."
    );
  }

  const entries: StructuredReadingBook[] = [];
  const seenKeys = new Set<string>();
  let readCount = 0;
  let toReadCount = 0;
  let currentlyReadingCount = 0;
  let duplicatesSkipped = 0;
  let skippedInvalidRows = 0;

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every((cell) => !cell.trim())) continue;

    const rawTitle = decodeHtmlEntities(
      cleanExcelFormulaWrapper(row[titleIdx] || "")
    )
      .replace(/\s+/g, " ")
      .trim();

    if (!rawTitle) {
      skippedInvalidRows++;
      continue;
    }

    let rawAuthor =
      authorIdx >= 0
        ? decodeHtmlEntities(cleanExcelFormulaWrapper(row[authorIdx] || ""))
            .replace(/\s+/g, " ")
            .trim()
        : "";

    if (
      authorIdx >= 0 &&
      headerRow[authorIdx] === "author l-f" &&
      rawAuthor.includes(",")
    ) {
      const parts = rawAuthor.split(",").map((p) => p.trim()).filter(Boolean);
      if (parts.length === 2) {
        rawAuthor = `${parts[1]} ${parts[0]}`;
      }
    }

    const rawBookId =
      bookIdIdx >= 0 ? cleanExcelFormulaWrapper(row[bookIdIdx] || "") : "";
    const goodreadsBookId = /^\d+$/.test(rawBookId) ? rawBookId : undefined;

    const rawRating =
      myRatingIdx >= 0 ? cleanExcelFormulaWrapper(row[myRatingIdx] || "") : "";
    const parsedRating = Number.parseInt(rawRating, 10);
    const userRating =
      Number.isFinite(parsedRating) && parsedRating >= 1 && parsedRating <= 5
        ? parsedRating
        : undefined;

    const rawShelf =
      exclusiveShelfIdx >= 0
        ? cleanExcelFormulaWrapper(row[exclusiveShelfIdx] || "")
            .toLowerCase()
            .trim()
        : "";
    const rawBookshelves =
      bookshelvesIdx >= 0
        ? cleanExcelFormulaWrapper(row[bookshelvesIdx] || "")
            .toLowerCase()
            .trim()
        : "";
    const rowReadCount =
      readCountIdx >= 0
        ? Number.parseInt(row[readCountIdx] || "0", 10)
        : 0;
    const hasDateRead =
      dateReadIdx >= 0 && Boolean((row[dateReadIdx] || "").trim());

    let shelf: ReadingShelfType;
    if (rawShelf === "read") {
      shelf = "read";
    } else if (rawShelf === "currently-reading") {
      shelf = "currently-reading";
    } else if (rawShelf === "to-read") {
      shelf = "to-read";
    } else if (rawBookshelves.split(/[\s,]+/).includes("currently-reading")) {
      shelf = "currently-reading";
    } else if (
      rawBookshelves.split(/[\s,]+/).includes("read") ||
      rowReadCount >= 1 ||
      hasDateRead
    ) {
      shelf = "read";
    } else {
      // Custom exclusive shelves without read dates/counts are treated as unread / to-read
      shelf = "to-read";
    }

    const entry: StructuredReadingBook = {
      title: rawTitle,
      author: rawAuthor || undefined,
      goodreadsBookId,
      userRating,
      shelf,
      source: "goodreads-csv",
    };

    const key = normalizeBookKey(entry);
    if (seenKeys.has(key)) {
      duplicatesSkipped++;
      continue;
    }
    seenKeys.add(key);
    entries.push(entry);

    if (shelf === "read") readCount++;
    else if (shelf === "to-read") toReadCount++;
    else currentlyReadingCount++;
  }

  if (entries.length === 0) {
    throw new Error("No valid book rows were found in the Goodreads CSV file.");
  }

  return {
    entries,
    readCount,
    toReadCount,
    currentlyReadingCount,
    duplicatesSkipped,
    skippedInvalidRows,
  };
}
