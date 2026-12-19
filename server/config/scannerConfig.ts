export type SecondaryScanStrategy = "adaptive" | "always" | "off";

export interface SecondaryScannerConfig {
  enabled: boolean;
  strategy: SecondaryScanStrategy;
  minImageDimensionForTiling: number;
  denseShelfBookThreshold: number;
  uncertainDetectionThreshold: number;
  maxAdditionalRequests: number;
  concurrency: number;
  overlapRatio: number;
  maxCropDimensionPx: number;
  cropJpegQuality: number;
}

export interface GoodreadsScraperConfig {
  perPage: number;
  maxPages: number;
  pageDelayMs: number;
  requestTimeoutMs: number;
}

export interface ScannerConfig {
  secondaryScan: SecondaryScannerConfig;
  goodreads: GoodreadsScraperConfig;
  diagnosticsEnabled: boolean;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseRatio(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0.05 && parsed <= 0.45 ? parsed : fallback;
}

export const SCANNER_CONFIG: ScannerConfig = {
  secondaryScan: {
    enabled: process.env.SCANNER_SECONDARY_ENABLED !== "false",
    strategy:
      process.env.SCANNER_SECONDARY_STRATEGY === "always" ||
      process.env.SCANNER_SECONDARY_STRATEGY === "off"
        ? process.env.SCANNER_SECONDARY_STRATEGY
        : "adaptive",
    minImageDimensionForTiling: parsePositiveInt(
      process.env.SCANNER_MIN_TILING_DIMENSION,
      900
    ),
    denseShelfBookThreshold: parsePositiveInt(
      process.env.SCANNER_DENSE_THRESHOLD,
      10
    ),
    uncertainDetectionThreshold: parsePositiveInt(
      process.env.SCANNER_UNCERTAIN_THRESHOLD,
      2
    ),
    // Default balanced adaptive tiling: up to 4 overlapping high-resolution regions
    maxAdditionalRequests: parsePositiveInt(
      process.env.SCANNER_MAX_REGIONS,
      4
    ),
    concurrency: parsePositiveInt(process.env.SCANNER_CONCURRENCY, 2),
    overlapRatio: parseRatio(process.env.SCANNER_OVERLAP_RATIO, 0.22),
    maxCropDimensionPx: parsePositiveInt(
      process.env.SCANNER_MAX_CROP_PX,
      2200
    ),
    cropJpegQuality: 92,
  },

  goodreads: {
    perPage: 100,
    maxPages: parsePositiveInt(process.env.GOODREADS_MAX_PAGES, 25),
    pageDelayMs: parsePositiveInt(process.env.GOODREADS_PAGE_DELAY_MS, 250),
    requestTimeoutMs: parsePositiveInt(process.env.GOODREADS_TIMEOUT_MS, 12000),
  },

  diagnosticsEnabled: process.env.SCANNER_DIAGNOSTICS !== "false",
};
