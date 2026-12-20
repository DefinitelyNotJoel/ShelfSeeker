export interface GoodreadsScraperConfig {
  perPage: number;
  maxPages: number;
  pageDelayMs: number;
  requestTimeoutMs: number;
}

export interface ScannerConfig {
  goodreads: GoodreadsScraperConfig;
  diagnosticsEnabled: boolean;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const SCANNER_CONFIG: ScannerConfig = {
  goodreads: {
    perPage: 100,
    maxPages: parsePositiveInt(process.env.GOODREADS_MAX_PAGES, 25),
    pageDelayMs: parsePositiveInt(process.env.GOODREADS_PAGE_DELAY_MS, 250),
    requestTimeoutMs: parsePositiveInt(process.env.GOODREADS_TIMEOUT_MS, 12000),
  },

  diagnosticsEnabled: process.env.SCANNER_DIAGNOSTICS !== "false",
};
